import * as Deferred from "effect/Deferred";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/** The SDK withholds stdout until tool results; tail task_started files for live output.
 * The private Claude layout can change; failures omit live output and retain the final result. */

const CLAUDE_TASK_OUTPUT_POLL_MS = 250;
/** Bound discovery when Claude never writes the file. */
const MAX_LOCATE_ATTEMPTS = 40;
/** Skip ahead of fast writers; only the tail is displayed. */
const MAX_READ_BYTES = 256 * 1024;

/** Claude Code's per-user temp root, or none where it has no uid (Windows). */
export function claudeTaskOutputRoot(
  environment: Readonly<Record<string, string | undefined>> | undefined,
  path: Path.Path,
  cwd: string | null,
  platform: NodeJS.Platform,
): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  // Claude Code's macOS build falls back to /tmp and ignores the TMPDIR that
  // launchd always sets. Its other builds use `os.tmpdir()`, which reads these
  // from the environment it was launched with. A relative value is relative
  // to Claude's working directory, not this server's.
  const fallback =
    platform === "darwin"
      ? "/tmp"
      : environment?.TMPDIR || environment?.TMP || environment?.TEMP || "/tmp";
  const base = environment?.CLAUDE_CODE_TMPDIR?.trim() || fallback;
  return path.resolve(cwd ?? ".", base, `claude-${uid}`);
}

/** Claude Code cuts a longer folder name to this length and appends a hash of the path. */
const CLAUDE_MAX_FOLDER_NAME = 200;

/** Looks in the folders Claude Code names after its launch cwd and the cwd it reports, and lists
 * the root only when the session is in neither. */
const locate = Effect.fn("ClaudeTaskOutputTail.locate")(function* (input: {
  readonly root: string;
  readonly cwd: string | null;
  readonly reportedCwd?: string | undefined;
  readonly sessionId: string;
  readonly taskId: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const taskFile = (project: string) =>
    path.join(input.root, project, input.sessionId, "tasks", `${input.taskId}.output`);
  const listRoot = fileSystem.readDirectoryEntries(input.root).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed(() => []),
  );
  // Every character outside [a-zA-Z0-9] becomes "-". The native CLI hashes a longer
  // name with Bun.hash, which Node lacks, so only the name's first part is known.
  const names = new Set(
    [input.cwd, input.reportedCwd].flatMap((cwd) =>
      cwd ? [cwd.replace(/[^a-zA-Z0-9]/g, "-")] : [],
    ),
  );
  let projects: ReadonlyArray<string> | undefined;
  const known: Array<string> = [];
  for (const name of names) {
    if (name.length <= CLAUDE_MAX_FOLDER_NAME) {
      known.push(name);
      continue;
    }
    projects ??= yield* listRoot;
    const prefix = `${name.slice(0, CLAUDE_MAX_FOLDER_NAME)}-`;
    known.push(...projects.filter((project) => project.startsWith(prefix)));
  }
  for (const project of known) {
    if (yield* exists(taskFile(project))) return Option.some(taskFile(project));
  }
  for (const project of known) {
    // The session is in this folder; Claude has not written the file yet.
    if (yield* exists(path.join(input.root, project, input.sessionId))) {
      return Option.none<string>();
    }
  }
  for (const project of projects ?? (yield* listRoot)) {
    if (known.includes(project)) continue;
    if (yield* exists(taskFile(project))) return Option.some(taskFile(project));
  }
  return Option.none<string>();
});

/** Complete stop on tool result or turn end, then await the effect. A file it found gets a final
 * read; a search still running gets one more poll interval. */
export const tailClaudeTaskOutput = Effect.fn("ClaudeTaskOutputTail.tail")(function* (input: {
  readonly root: string;
  /** The cwd Claude was launched in; it names Claude's folder under the root. */
  readonly cwd: string | null;
  /** The cwd Claude reports. A session resumed into its worktree writes to the folder named
   * after that one, while its folder from before the resume may still exist. */
  readonly reportedCwd?: string | undefined;
  readonly sessionId: string;
  readonly taskId: string;
  readonly stop: Deferred.Deferred<void>;
  readonly onChunk: (chunk: string) => Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pause = Deferred.await(input.stop).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({
      duration: CLAUDE_TASK_OUTPUT_POLL_MS,
      orElse: () => Effect.succeed(false),
    }),
  );
  // A fast command stops the tail before its first search is through. The wait is short, since
  // a slow disk must not hold the caller's stop, which every later message waits on.
  const stopped = Deferred.await(input.stop).pipe(
    Effect.andThen(Effect.sleep(CLAUDE_TASK_OUTPUT_POLL_MS)),
    Effect.as(Option.none<string>()),
  );
  let file = Option.none<string>();
  for (let attempt = 0; Option.isNone(file); attempt += 1) {
    file = yield* Effect.raceFirst(locate(input), stopped);
    if (Option.isSome(file)) break;
    if (attempt + 1 >= MAX_LOCATE_ATTEMPTS || (yield* pause)) return;
  }
  const filePath = file.value;
  let decoder = new TextDecoder("utf-8", { fatal: false });
  let offset = 0;
  let last = yield* Deferred.isDone(input.stop);
  while (true) {
    const size = yield* fileSystem.stat(filePath).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => offset),
    );
    if (size < offset) {
      offset = 0;
      decoder = new TextDecoder("utf-8", { fatal: false });
    }
    if (size > offset) {
      const start = size - offset > MAX_READ_BYTES ? size - MAX_READ_BYTES : offset;
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fileSystem.open(filePath, { flag: "r" });
          yield* handle.seek(BigInt(start), "start");
          return yield* handle.readAlloc(size - start);
        }),
      ).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
      if (Option.isSome(bytes)) {
        // Skipped output must not splice two unrelated lines together.
        const skipped = start > offset;
        let first = 0;
        if (skipped) {
          // Reset partial UTF-8 bytes, and skip the rest of a code point the cut landed inside.
          decoder = new TextDecoder("utf-8", { fatal: false });
          while (((bytes.value[first] ?? 0) & 0xc0) === 0x80) first += 1;
        }
        offset = start + bytes.value.byteLength;
        const text =
          (skipped ? "\n" : "") + decoder.decode(bytes.value.subarray(first), { stream: true });
        if (text.length > 0) yield* input.onChunk(text);
      }
    }
    if (last) {
      const rest = decoder.decode();
      if (rest.length > 0) yield* input.onChunk(rest);
      return;
    }
    last = yield* pause;
  }
});
