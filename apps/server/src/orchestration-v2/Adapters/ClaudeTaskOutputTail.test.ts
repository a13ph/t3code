import * as NodeServices from "@effect/platform-node/NodeServices";
import { compareEntryNames } from "@t3tools/shared/directoryEntries";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import { claudeTaskOutputRoot, tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";

const SESSION_ID = "0c91bb28-9e89-4889-bd22-3de9880233d3";
const TASK_ID = "bk6xreeye";
const CWD = "/private/tmp/project";

const makeTaskFile = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-task-output-" });
  const tasks = path.join(root, "-private-tmp-project", SESSION_ID, "tasks");
  return { root, tasks, file: path.join(tasks, `${TASK_ID}.output`) };
});

/** The real file system, recording the paths the tail lists and checks. */
const recordingFileSystem = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const listed: Array<string> = [];
  const checked: Array<string> = [];
  const recording: FileSystem.FileSystem = {
    ...fileSystem,
    // Sorted, so a scan visits the entries in a fixed order.
    readDirectoryEntries: (directory) =>
      Effect.sync(() => listed.push(directory)).pipe(
        Effect.andThen(fileSystem.readDirectoryEntries(directory)),
        Effect.map((entries) => entries.toSorted(compareEntryNames)),
      ),
    exists: (target) =>
      Effect.sync(() => checked.push(target)).pipe(Effect.andThen(fileSystem.exists(target))),
  };
  return { recording, listed, checked };
});

// TestClock cannot interleave with real filesystem I/O; tests that wait on a poll use the live clock.
describe("tailClaudeTaskOutput", () => {
  it.live("follows a file that appears after the task starts, across split characters", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { root, tasks, file } = yield* makeTaskFile;
        const chunks = yield* Queue.unbounded<string>();
        yield* tailClaudeTaskOutput({
          root,
          cwd: CWD,
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop: yield* Deferred.make<void>(),
          onChunk: (chunk) => Queue.offer(chunks, chunk),
        }).pipe(Effect.forkScoped);

        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        // Split the two-byte é across writes.
        const encoded = new TextEncoder().encode("café 1\n");
        yield* fileSystem.writeFile(file, encoded.subarray(0, 4));
        assert.equal(yield* Queue.take(chunks), "caf");

        yield* fileSystem.writeFile(file, encoded);
        assert.equal(yield* Queue.take(chunks), "é 1\n");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("skips ahead when the command writes faster than it is read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { root, tasks, file } = yield* makeTaskFile;
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(file, "start\n");
        const chunks = yield* Queue.unbounded<string>();
        yield* tailClaudeTaskOutput({
          root,
          cwd: CWD,
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop: yield* Deferred.make<void>(),
          onChunk: (chunk) => Queue.offer(chunks, chunk),
        }).pipe(Effect.forkScoped);
        assert.equal(yield* Queue.take(chunks), "start\n");

        // The skip lands on the second byte of a two-byte é.
        yield* fileSystem.writeFileString(file, `start\n${"é\n".repeat(1_000_000)}end.\n`);
        const flooded = yield* Queue.take(chunks);
        assert.isAtMost(flooded.length, 256 * 1024 + 1);
        assert.equal(flooded.slice(0, 3), "\n\né");
        assert.isTrue(flooded.endsWith("é\nend.\n"));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("finds the file in the folder Claude names after its cwd without listing the root", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-task-output-" });
        const tasks = path.join(root, "-work-my-project-v2", SESSION_ID, "tasks");
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(path.join(tasks, `${TASK_ID}.output`), "done\n");
        const { recording, listed } = yield* recordingFileSystem;
        const chunks = yield* Queue.unbounded<string>();
        yield* tailClaudeTaskOutput({
          root,
          cwd: "/work/my_project.v2",
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop: yield* Deferred.make<void>(),
          onChunk: (chunk) => Queue.offer(chunks, chunk),
        }).pipe(Effect.provideService(FileSystem.FileSystem, recording), Effect.forkScoped);

        assert.equal(yield* Queue.take(chunks), "done\n");
        assert.deepEqual(listed, []);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("finds the file of a session resumed into its worktree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-task-output-" });
        // The process before the resume left the session's folder under the launch cwd's name.
        yield* fileSystem.makeDirectory(path.join(root, "-work-project", SESSION_ID, "tasks"), {
          recursive: true,
        });
        const tasks = path.join(root, "-work-project-worktree", SESSION_ID, "tasks");
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(path.join(tasks, `${TASK_ID}.output`), "done\n");
        const { recording, listed } = yield* recordingFileSystem;
        const chunks = yield* Queue.unbounded<string>();
        yield* tailClaudeTaskOutput({
          root,
          cwd: "/work/project",
          reportedCwd: "/work/project-worktree",
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop: yield* Deferred.make<void>(),
          onChunk: (chunk) => Queue.offer(chunks, chunk),
        }).pipe(Effect.provideService(FileSystem.FileSystem, recording), Effect.forkScoped);

        assert.equal(yield* Queue.take(chunks), "done\n");
        assert.deepEqual(listed, []);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("checks only the folders that start with a long cwd's cut name", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-task-output-" });
        // Claude keeps 200 characters of a longer name and appends a hash of the cwd.
        const project = `-work-${"deep-".repeat(38)}deep-1x9k2a`;
        const tasks = path.join(root, project, SESSION_ID, "tasks");
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.makeDirectory(path.join(root, "-tmp-other"));
        yield* fileSystem.writeFileString(path.join(tasks, `${TASK_ID}.output`), "done\n");
        const { recording, checked } = yield* recordingFileSystem;
        const chunks = yield* Queue.unbounded<string>();
        yield* tailClaudeTaskOutput({
          root,
          cwd: `/work/${"deep/".repeat(50)}project`,
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop: yield* Deferred.make<void>(),
          onChunk: (chunk) => Queue.offer(chunks, chunk),
        }).pipe(Effect.provideService(FileSystem.FileSystem, recording), Effect.forkScoped);

        assert.equal(yield* Queue.take(chunks), "done\n");
        assert.deepEqual(
          checked.filter((target) => target.includes("-tmp-other")),
          [],
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reads the file of a command that ended before the first search", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { root, tasks, file } = yield* makeTaskFile;
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(file, "done\n");
        const stop = yield* Deferred.make<void>();
        yield* Deferred.succeed(stop, undefined);
        const chunks: Array<string> = [];
        yield* tailClaudeTaskOutput({
          root,
          cwd: CWD,
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop,
          onChunk: (chunk) => Effect.sync(() => void chunks.push(chunk)),
        });

        assert.deepEqual(chunks, ["done\n"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("ends a search the file system never answers soon after stop fires", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const searching = yield* Deferred.make<void>();
        const stuck = Deferred.succeed(searching, undefined).pipe(Effect.andThen(Effect.never));
        const stop = yield* Deferred.make<void>();
        const tail = yield* tailClaudeTaskOutput({
          root: "/claude-temp",
          cwd: CWD,
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          stop,
          onChunk: () => Effect.void,
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({ exists: () => stuck, readDirectoryEntries: () => stuck }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(searching);

        yield* Deferred.succeed(stop, undefined);
        yield* Fiber.join(tail);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("claudeTaskOutputRoot", () => {
  it.effect.skipIf(process.getuid === undefined)(
    "uses the temp dir Claude Code resolves from its environment on each platform",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const user = `claude-${process.getuid?.()}`;
        const root = (
          environment: Record<string, string>,
          platform: NodeJS.Platform,
          cwd: string | null = null,
        ) => claudeTaskOutputRoot(environment, path, cwd, platform);
        assert.equal(root({ TMPDIR: "/var/folders/x/T/" }, "linux"), `/var/folders/x/T/${user}`);
        assert.equal(root({ TMP: "/tmp/user/1000" }, "linux"), `/tmp/user/1000/${user}`);
        assert.equal(root({}, "linux"), `/tmp/${user}`);
        assert.equal(root({ TMPDIR: "/var/folders/x/T/" }, "darwin"), `/tmp/${user}`);
        assert.equal(
          root({ CLAUDE_CODE_TMPDIR: "/srv/claude", TMPDIR: "/var/folders/x/T/" }, "linux"),
          `/srv/claude/${user}`,
        );
        assert.equal(
          root({ CLAUDE_CODE_TMPDIR: "/srv/claude", TMPDIR: "/var/folders/x/T/" }, "darwin"),
          `/srv/claude/${user}`,
        );
        assert.equal(
          root({ TMPDIR: "tmp" }, "linux", "/work/project"),
          `/work/project/tmp/${user}`,
        );
        assert.equal(
          root({ CLAUDE_CODE_TMPDIR: "../claude" }, "darwin", "/work/project"),
          `/work/claude/${user}`,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
