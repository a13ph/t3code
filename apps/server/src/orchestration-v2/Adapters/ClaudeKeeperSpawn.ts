// oxlint-disable effecttsgo/node-builtin-import -- the SDK's spawn hook takes a ChildProcess-shaped object, and the socket is a host path.
// oxlint-disable effecttsgo/global-console -- the SDK calls the spawner outside the Effect runtime.
// oxlint-disable effecttsgo/global-timers -- lines are acknowledged from the SDK's own callbacks, outside the Effect runtime.
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

// @ts-ignore - plain ESM without types
import { attachExisting, request, spawnNew } from "../../t3Keeper/shim.mjs";
import type { spawnClaudeProcessGroup } from "./ClaudeAdapter.ts";

/**
 * The keeper holds every stdout line until T3 acknowledges it, this long or twice that after the
 * message it carried was handled, so its events reached the database first. A restart replays the
 * lines after that point; the few handled just before it arrive twice.
 */
const KEEPER_ACK_LAG_MS = 1_000;

type SpawnedClaude = SpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid" | "once">;

/** The socket `T3_KEEPER_SOCKET` names; a relative path is taken under `$XDG_RUNTIME_DIR`. */
export function keeperSocketPath(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.T3_KEEPER_SOCKET;
  if (!raw) return undefined;
  if (NodePath.isAbsolute(raw)) return raw;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    console.warn(
      `t3-keeper: T3_KEEPER_SOCKET=${raw} is relative and XDG_RUNTIME_DIR is unset, spawning claude without the keeper`,
    );
    return undefined;
  }
  return NodePath.join(runtimeDir, raw);
}

interface KeeperChild extends SpawnedClaude {
  readonly handle: string | null;
  readonly local: boolean;
  readonly detached: boolean;
  readonly cursor: number;
  ack(after: number): Promise<unknown>;
  detach(): unknown;
}

/** One CLI in the keeper, as the SDK's spawner plus the hooks that acknowledge its lines. */
interface KeeperSpawner {
  /** The SDK's `spawnClaudeCodeProcess`. */
  readonly spawn: (options: SpawnOptions) => SpawnedClaude;
  /** Called for each message the SDK yields, in order: ties it to its stdout line. */
  readonly yielded: (message: { readonly type?: unknown }) => void;
  /** Called once a yielded message is handled: its line may be acknowledged. */
  readonly handled: (message: object) => void;
  /** Called before a prompt is sent: the result says whether its line reached the CLI by now. */
  readonly trackPrompt: (uuid: string) => () => boolean;
  /** Whether a shutdown left the CLI running in the keeper: this server never sees it exit. */
  readonly detached: () => boolean;
}

interface KeeperSpawnerOptions {
  readonly socketPath: string;
  readonly threadId: string;
  readonly onStderr?: (text: string) => void;
  /** The keeper's CLI exited. A CLI `spawnLocal` started reports its own exit. */
  readonly onExit?: (sigkill: boolean) => void;
}

// Lines the SDK consumes itself and never yields as a message
// (Query.readMessages in @anthropic-ai/claude-agent-sdk).
const UNYIELDED_LINE_TYPES = new Set([
  "control_request",
  "control_response",
  "control_cancel_request",
  "keep_alive",
  "transcript_mirror",
]);
const LINE_TYPE_PREFIX = /^\s*\{\s*"type"\s*:\s*"([^"\\]*)"/;

/** A session state the SDK keeps to itself; one without the flag is yielded. */
function isHostOnlySessionState(line: string): boolean {
  if (!line.includes("sdk_host_only")) return false;
  try {
    const parsed: unknown = JSON.parse(line);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      Reflect.get(parsed, "subtype") === "session_state_changed" &&
      Reflect.get(parsed, "sdk_host_only") === true
    );
  } catch {
    return false;
  }
}

/** The `type` of the message the SDK yields for a stdout line, or undefined when it yields none. */
function yieldedLineType(line: string): string | undefined {
  let type = LINE_TYPE_PREFIX.exec(line)?.[1];
  if (type === undefined) {
    if (line.trim() === "") return undefined;
    try {
      const parsed: unknown = JSON.parse(line);
      const parsedType: unknown =
        typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "type") : undefined;
      type = typeof parsedType === "string" ? parsedType : "";
    } catch {
      return undefined;
    }
  }
  if (type === "system" && isHostOnlySessionState(line)) return undefined;
  return UNYIELDED_LINE_TYPES.has(type) ? undefined : type;
}

type ControlLineType = "control_request" | "control_response" | "control_cancel_request";

/** The `request_id` of a control request, response or cancel line, or undefined. */
function controlRequestId(line: string, type: ControlLineType): string | undefined {
  if (!line.includes(type)) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || Reflect.get(parsed, "type") !== type) {
      return undefined;
    }
    const holder: unknown = type === "control_response" ? Reflect.get(parsed, "response") : parsed;
    const id: unknown =
      typeof holder === "object" && holder !== null ? Reflect.get(holder, "request_id") : undefined;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Acknowledges the highest line below every open one: a yielded message's line closes once the
 * adapter handled it, a control request's once it is answered or cancelled, so a restart replays
 * an open prompt. Stops for good once a yielded message does not match the line it expected.
 */
function makeLineCursor(threadId: string, start: number) {
  let child: KeeperChild | undefined;
  const lines: Array<{ readonly n: number; readonly type: string }> = [];
  const lineOf = new WeakMap<object, number>();
  const open = new Set<number>();
  const requestLines = new Map<string, number>();
  const unwrittenPrompts = new Set<string>();
  let broken = false;
  let lastHandled = start;
  let handledThrough = start;
  let snapshot = start;
  let acked = start;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = () => {
    timer = undefined;
    if (child === undefined || child.detached || child.local) return;
    if (snapshot > acked) {
      acked = snapshot;
      child.ack(acked).catch(() => {});
    }
    snapshot = handledThrough;
    if (handledThrough > acked) schedule();
  };
  const schedule = () => {
    timer = setTimeout(tick, KEEPER_ACK_LAG_MS);
    timer.unref?.();
  };
  const stopTracking = (reason: string) => {
    if (broken) return;
    broken = true;
    lines.length = 0;
    open.clear();
    requestLines.clear();
    console.warn(`t3-keeper: thread ${threadId} stops acknowledging lines: ${reason}`);
  };
  const markHandled = (n: number) => {
    if (broken || !open.delete(n)) return;
    // Yielded messages arrive in sequence. Control requests have their own lifetime.
    for (const pending of open) {
      if (pending >= n) break;
      open.delete(pending);
    }
    advance(n);
  };
  const advance = (n: number) => {
    if (n > lastHandled) lastHandled = n;
    // Both collections are in line order, so only their first entries can block an ack.
    const message = open.values().next().value;
    const request = requestLines.values().next().value;
    let through = lastHandled;
    if (message !== undefined) through = Math.min(through, message - 1);
    if (request !== undefined) through = Math.min(through, request - 1);
    if (through > handledThrough) handledThrough = through;
    if (timer === undefined && handledThrough > acked) {
      snapshot = handledThrough;
      schedule();
    }
  };
  const settleRequest = (requestId: string | undefined) => {
    if (requestId === undefined) return;
    const n = requestLines.get(requestId);
    if (n === undefined) return;
    requestLines.delete(requestId);
    advance(n);
  };
  // A line the SDK keeps to itself is done once written. Those before the first handled
  // message wait for it, so the first acknowledgement covers a message.
  const consumed = (n: number) => {
    if (!broken && lastHandled > start) advance(n);
  };

  return {
    bind(spawned: KeeperChild) {
      child = spawned;
      const stdout = spawned.stdout as NodeStream.PassThrough;
      const write = stdout.write;
      // The shim moves its cursor to a line's number, then writes the line.
      stdout.write = function (
        this: NodeStream.PassThrough,
        chunk: unknown,
        ...rest: Array<unknown>
      ) {
        if (!broken && !spawned.local && typeof chunk === "string") {
          const line = chunk.endsWith("\n") ? chunk.slice(0, -1) : chunk;
          const type = yieldedLineType(line);
          if (type !== undefined) {
            lines.push({ n: spawned.cursor, type });
            open.add(spawned.cursor);
          } else {
            const requestId = controlRequestId(line, "control_request");
            if (requestId !== undefined) {
              if (requestLines.has(requestId)) {
                stopTracking("duplicate open control request");
              } else {
                requestLines.set(requestId, spawned.cursor);
              }
            } else {
              settleRequest(controlRequestId(line, "control_cancel_request"));
              consumed(spawned.cursor);
            }
          }
        }
        return Reflect.apply(write, this, [chunk, ...rest]);
      } as NodeStream.PassThrough["write"];
      // The SDK answers a control request with one write of one line.
      const stdin = spawned.stdin as NodeStream.Writable;
      const writeIn = stdin.write;
      stdin.write = function (this: NodeStream.Writable, chunk: unknown, ...rest: Array<unknown>) {
        if (!broken && !spawned.local && typeof chunk === "string" && requestLines.size > 0) {
          for (const line of chunk.split("\n")) {
            settleRequest(controlRequestId(line, "control_response"));
          }
        }
        const prompts =
          spawned.local || typeof chunk !== "string"
            ? []
            : [...unwrittenPrompts].filter((uuid) => chunk.includes(uuid));
        if (prompts.length === 0) return Reflect.apply(writeIn, this, [chunk, ...rest]);
        const callback = rest.findLast(
          (argument): argument is (error?: Error | null) => void => typeof argument === "function",
        );
        const onWritten = (error?: Error | null) => {
          // A write the detach cut off ends without an error too.
          if (error == null && !spawned.detached) {
            for (const uuid of prompts) unwrittenPrompts.delete(uuid);
          }
          callback?.(error);
        };
        return Reflect.apply(writeIn, this, [
          chunk,
          ...rest.filter((argument) => argument !== callback),
          onWritten,
        ]);
      } as NodeStream.Writable["write"];
    },
    yielded(message: { readonly type?: unknown }) {
      if (broken || child === undefined || child.local) return;
      const line = lines.shift();
      const type = typeof message.type === "string" ? message.type : "";
      if (line === undefined || line.type !== type) {
        stopTracking(`message ${type} does not match line ${line?.n ?? "none"} (${line?.type})`);
        return;
      }
      lineOf.set(message, line.n);
    },
    handled(message: object) {
      const n = lineOf.get(message);
      if (n !== undefined) markHandled(n);
    },
    trackPrompt(uuid: string) {
      unwrittenPrompts.add(uuid);
      return () => !unwrittenPrompts.has(uuid);
    },
    detached: () => child?.detached === true,
  };
}

function makeSpawner(
  options: KeeperSpawnerOptions,
  start: number,
  spawner: (options: SpawnOptions) => KeeperChild,
): KeeperSpawner {
  const { threadId } = options;
  const cursor = makeLineCursor(threadId, start);
  return {
    spawn: (spawnOptions) => {
      // A T3 server or test run started by the CLI must not spawn into this keeper.
      const { T3_KEEPER_SOCKET: _, ...env } = spawnOptions.env;
      const child = spawner({ ...spawnOptions, env });
      cursor.bind(child);
      liveChildren.set(child, threadId);
      child.once("exit", (_code: number | null, signal: NodeJS.Signals | null) => {
        liveChildren.delete(child);
        if (!child.local) options.onExit?.(signal === "SIGKILL");
      });
      child.once("error", () => {
        // An aborted local child emits "error" too, and its exit follows.
        if (!child.local) liveChildren.delete(child);
      });
      return child;
    },
    yielded: cursor.yielded,
    handled: cursor.handled,
    trackPrompt: cursor.trackPrompt,
    detached: cursor.detached,
  };
}

/**
 * A new CLI for one thread. It and its commands are the keeper's children, and the keeper kills
 * the CLI's process group once it exits. `spawnLocal` starts the CLI when the keeper cannot be
 * reached for 10 s; that one dies with the server, and reports its stderr and exit itself.
 */
export function keeperSpawnProcess(
  options: KeeperSpawnerOptions & {
    readonly connectRetryMs?: number;
    readonly spawnLocal: (options: SpawnOptions) => SpawnedClaude;
  },
): KeeperSpawner {
  return makeSpawner(
    options,
    0,
    spawnNew({
      socketPath: options.socketPath,
      name: options.threadId,
      group: true,
      onStderr: options.onStderr,
      // A keeper that is restarting still gets the CLI.
      connectRetryMs: options.connectRetryMs ?? 10_000,
      spawnLocal: options.spawnLocal,
      onFallback: (error: NodeJS.ErrnoException) => {
        console.warn(
          `t3-keeper: ${options.socketPath} unreachable (${error.code ?? error.message}), spawning claude locally for thread ${options.threadId}`,
        );
      },
    }),
  );
}

/**
 * Attaches to a thread's CLI that outlived the previous server, from the line after `after`. The
 * SDK's argv is ignored: the CLI already runs.
 */
function keeperAttachProcess(
  options: KeeperSpawnerOptions & { readonly handle: string; readonly after: number },
): KeeperSpawner {
  return makeSpawner(
    options,
    options.after,
    attachExisting({
      socketPath: options.socketPath,
      handle: options.handle,
      after: options.after,
      onStderr: options.onStderr,
    }),
  );
}

type SpawnProcessGroup = typeof spawnClaudeProcessGroup;
type ProcessGroupHandlers =
  Parameters<SpawnProcessGroup> extends [unknown, ...infer Handlers] ? Handlers : never;

/**
 * A thread's CLI in the keeper: a new one, or with `reattach` the one that outlived the previous
 * server. Its `spawn` takes the arguments of `spawnLocal`. Undefined without a keeper socket.
 */
export function keeperProcessGroup(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly threadId: string;
  readonly reattach: { readonly handle: string; readonly after: number } | undefined;
  readonly spawnLocal: SpawnProcessGroup;
}) {
  const socketPath = keeperSocketPath(input.env);
  if (socketPath === undefined) return undefined;
  let handlers: ProcessGroupHandlers = [];
  const options: KeeperSpawnerOptions = {
    socketPath,
    threadId: input.threadId,
    onStderr: (text) => {
      const [, onStderr] = handlers;
      onStderr?.(text);
    },
    onExit: (sigkill) => {
      const [onExit, , onStderrClose] = handlers;
      onStderrClose?.();
      onExit?.(sigkill);
    },
  };
  const keeper =
    input.reattach === undefined
      ? keeperSpawnProcess({
          ...options,
          spawnLocal: (spawnOptions) => input.spawnLocal(spawnOptions, ...handlers),
        })
      : keeperAttachProcess({
          ...options,
          handle: input.reattach.handle,
          after: input.reattach.after,
        });
  return {
    ...keeper,
    spawn: (spawnOptions: SpawnOptions, ...spawnHandlers: ProcessGroupHandlers) => {
      handlers = spawnHandlers;
      return keeper.spawn(spawnOptions);
    },
  };
}

/** A CLI in the keeper a restarted server can attach to. */
interface KeeperThread {
  readonly handle: string;
  /** The last line the previous server acknowledged. */
  readonly after: number;
  /** A server is connected to it. */
  readonly attached: boolean;
  /** The keeper ran out of room and dropped lines after `after`: nobody can attach any more. */
  readonly lostLines: boolean;
}

/**
 * The keeper's CLIs by thread id: those still running, or exited with lines nobody acknowledged.
 * Undefined without a keeper socket or when the keeper does not answer.
 */
export async function listKeeperThreads(options: {
  readonly env: NodeJS.ProcessEnv;
}): Promise<ReadonlyMap<string, KeeperThread> | undefined> {
  const socketPath = keeperSocketPath(options.env);
  if (socketPath === undefined) return undefined;
  let reply: { readonly ok?: boolean; readonly handles?: ReadonlyArray<KeeperListEntry> };
  try {
    reply = await request(socketPath, { op: "list" }, { timeoutMs: 5_000 });
  } catch (error) {
    console.warn(`t3-keeper: ${socketPath} did not answer list (${String(error)})`);
    return undefined;
  }
  if (reply.ok !== true || reply.handles === undefined) return undefined;
  const newest = new Map<string, KeeperListEntry>();
  for (const entry of reply.handles) {
    if (typeof entry.name !== "string" || typeof entry.handle !== "string") continue;
    if (!entry.alive && entry.last <= entry.acked) continue;
    const seen = newest.get(entry.name);
    if (seen === undefined || seen.created < entry.created) newest.set(entry.name, entry);
  }
  return new Map(
    [...newest].map(([threadId, entry]) => [
      threadId,
      {
        handle: entry.handle,
        after: entry.acked,
        attached: entry.attached,
        lostLines: entry.first > entry.acked + 1,
      },
    ]),
  );
}

/**
 * Ends a thread's CLI in the keeper (stdin EOF, then signals) and drops its held lines. Best
 * effort: false without a keeper socket or an answer.
 */
export async function closeKeeperThread(
  handle: string,
  options: { readonly env: NodeJS.ProcessEnv },
): Promise<boolean> {
  const socketPath = keeperSocketPath(options.env);
  if (socketPath === undefined) return false;
  try {
    // The keeper answers once the CLI exited: EOF, then SIGTERM and SIGKILL.
    const reply = await request(socketPath, { op: "close", handle }, { timeoutMs: 15_000 });
    return reply?.ok === true;
  } catch (error) {
    console.warn(`t3-keeper: ${socketPath} did not close ${handle} (${String(error)})`);
    return false;
  }
}

interface KeeperListEntry {
  readonly handle: string;
  readonly name: string | null;
  readonly alive: boolean;
  readonly attached: boolean;
  /** The oldest line it still holds. */
  readonly first: number;
  readonly last: number;
  readonly acked: number;
  readonly created: string;
}

/** A CLI shutdown left running in the keeper, and what the adapter knew of its turn then. */
interface KeeperDetachedThread {
  readonly handle: string;
  readonly adapterState: unknown;
}

const liveChildren = new Map<KeeperChild, string>();
const turnStateReaders = new Map<string, () => unknown>();
const detachedThreads = new Map<string, KeeperDetachedThread>();

/** How the adapter's live turn state of a thread is read when shutdown detaches its CLI. */
export function registerKeeperTurnState(threadId: string, read: () => unknown): void {
  turnStateReaders.set(threadId, read);
}

/** Drops a thread's turn state reader, unless a later query replaced it. */
export function unregisterKeeperTurnState(threadId: string, read: () => unknown): void {
  if (turnStateReaders.get(threadId) === read) turnStateReaders.delete(threadId);
}

/** The threads with a registered turn state reader. */
export function keeperTurnStateThreads(): ReadonlyArray<string> {
  return [...turnStateReaders.keys()];
}

/**
 * Runs on SIGTERM and SIGINT, before anything closes: drops each keeper child's connection without
 * an EOF, so the SDK's close no longer reaches it and its turn runs on in the keeper. A stop of one
 * session still ends its CLI.
 */
export function detachKeeperChildren(): number {
  let detached = 0;
  for (const [child, threadId] of liveChildren) {
    if (child.local) continue;
    child.detach();
    // Without a handle the keeper had not answered the spawn yet.
    if (child.handle !== null) {
      detachedThreads.set(threadId, {
        handle: child.handle,
        adapterState: turnStateReaders.get(threadId)?.() ?? null,
      });
    }
    detached += 1;
  }
  liveChildren.clear();
  if (detached > 0) {
    console.warn(`t3-keeper: shutdown detached ${detached} claude process(es)`);
  }
  return detached;
}

/**
 * Threads whose CLI shutdown left running in the keeper, by thread id. Shutdown records nothing as
 * ended for them: the next server attaches to the CLI again.
 */
export function keeperDetachedThreads(): ReadonlyMap<string, KeeperDetachedThread> {
  return detachedThreads;
}

/** Drops the turn state of a detached CLI that shutdown closes: no next server needs it. */
export function dropDetachedTurnState(threadId: string): void {
  const detached = detachedThreads.get(threadId);
  if (detached !== undefined) detachedThreads.set(threadId, { ...detached, adapterState: null });
}
