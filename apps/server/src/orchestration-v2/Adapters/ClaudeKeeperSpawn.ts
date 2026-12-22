// oxlint-disable effecttsgo/node-builtin-import -- the SDK's spawn hook takes a ChildProcess-shaped object, and the socket is a host path.
// oxlint-disable effecttsgo/global-console -- the SDK calls the spawner outside the Effect runtime.
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

// @ts-ignore - plain ESM without types
import { spawnNew } from "../../t3Keeper/shim.mjs";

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

/**
 * The SDK's `spawnClaudeCodeProcess` for one thread. The CLI and its commands are the keeper's
 * children, and the keeper kills the CLI's process group once it exits. `spawnLocal` starts the
 * CLI when the keeper cannot be reached, and then reports its stderr and exit itself.
 */
export function keeperSpawnProcess(options: {
  readonly socketPath: string;
  readonly threadId: string;
  readonly connectRetryMs?: number;
  readonly onStderr?: (text: string) => void;
  readonly onExit?: (sigkill: boolean) => void;
  readonly spawnLocal: (options: SpawnOptions) => SpawnedClaude;
}): (options: SpawnOptions) => SpawnedClaude {
  const spawner = spawnNew({
    socketPath: options.socketPath,
    name: options.threadId,
    group: true,
    onStderr: options.onStderr,
    // Nothing reattaches, so the keeper may drop each line once delivered.
    autoAck: true,
    // A keeper that is restarting still gets the CLI.
    connectRetryMs: options.connectRetryMs ?? 10_000,
    spawnLocal: options.spawnLocal,
    onFallback: (error: NodeJS.ErrnoException) => {
      console.warn(
        `t3-keeper: ${options.socketPath} unreachable (${error.code ?? error.message}), spawning claude locally for thread ${options.threadId}`,
      );
    },
  });
  return (spawnOptions) => {
    // A T3 server or test run started by the CLI must not spawn into this keeper.
    const { T3_KEEPER_SOCKET: _, ...env } = spawnOptions.env;
    const child = spawner({ ...spawnOptions, env });
    child.once("exit", (_code: number | null, signal: NodeJS.Signals | null) => {
      if (!child.local) options.onExit?.(signal === "SIGKILL");
    });
    return child;
  };
}
