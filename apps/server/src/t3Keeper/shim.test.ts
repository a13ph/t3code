// oxlint-disable effecttsgo/node-builtin-import -- a real socket stands in for the keeper.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";

// @ts-ignore - plain ESM without types
import { LineSplitter, frame } from "./lines.mjs";
// @ts-ignore - plain ESM without types
import { KeeperProcess } from "./shim.mjs";

const LINES = 64;
const LINE = "x".repeat(16 * 1024);

/** A keeper whose child writes more than stdout holds, and exits on a signal or an EOF. */
async function fakeKeeper() {
  const name = `t3-shim-${NodeCrypto.randomUUID()}`;
  const socketPath =
    HostProcess.Platform.defaultValue() === "win32"
      ? `\\\\.\\pipe\\${name}`
      : NodePath.join(NodeOS.tmpdir(), `${name}.sock`);
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    const lines = new LineSplitter((raw: string) => {
      const { id, op } = JSON.parse(raw) as { id: number; op: string };
      socket.write(frame({ id, ok: true, handle: "h", pid: 1, first: 1, last: 0 }));
      if (op === "spawn") {
        for (let n = 1; n <= LINES; n += 1) socket.write(frame({ ev: "out", n, line: LINE }));
      }
      if (op === "signal" || op === "eof") {
        socket.write(frame({ ev: "exit", code: 0, signal: null }));
      }
    });
    socket.on("data", (chunk) => lines.push(chunk));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { server, socketPath };
}

describe("KeeperProcess", () => {
  it.each([
    ["kill", (child: KeeperProcess) => child.kill("SIGKILL")],
    ["the end of stdin", (child: KeeperProcess) => child.stdin.end()],
  ])("reports the exit after %s when nobody reads stdout", async (_name, end) => {
    const { server, socketPath } = await fakeKeeper();
    const child = new KeeperProcess(
      { socketPath, mode: "spawn" },
      { command: "claude", args: [], cwd: ".", env: {} },
    );
    try {
      let exit: unknown = null;
      child.once("exit", (code: number | null, signal: string | null) => {
        exit = { code, signal };
      });
      // Held back while the caller may still read: the pause itself has to stay.
      await expect.poll(() => child._sock.isPaused()).toBe(true);
      expect(child.cursor).toBeLessThan(LINES);
      end(child);
      await expect.poll(() => exit, { timeout: 3_000 }).toEqual({ code: 0, signal: null });
    } finally {
      child._sock.destroy();
      server.close();
    }
  });
});
