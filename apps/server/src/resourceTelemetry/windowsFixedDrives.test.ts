import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as NodeWorkerThreads from "node:worker_threads";

import {
  NativeModulePath,
  NativeWorkerGate,
  readWindowsFixedDrivesNative,
} from "./windowsFixedDrives.ts";

const writeFakeKoffiModule = Effect.fn("writeFakeKoffiModule")(function* (body: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "windows-fixed-drives-" });
  const modulePath = `${dir}/fake-koffi.cjs`;
  yield* fs.writeFileString(modulePath, body);
  return modulePath;
});

describe("readWindowsFixedDrivesNative", () => {
  it.effect("times out a stalled volume query and holds the admission slot until worker exit", () =>
    Effect.gen(function* () {
      // terminate() interrupts JS waits such as Atomics.wait, but not a blocking native call.
      // spawnSync stands in for a Win32 volume query that cannot abort until it returns.
      const channelName = "windows-fixed-drives-stall";
      const stalledPath = yield* writeFakeKoffiModule(`
const { BroadcastChannel } = require("node:worker_threads");
const { spawnSync } = require("node:child_process");
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => 1 << 2;
        if (name === "GetDriveTypeW") return () => 3;
        return () => {
          new BroadcastChannel(${JSON.stringify(channelName)}).postMessage("stalled");
          spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 5_000)"]);
          return 0;
        };
      },
    };
  },
};
`);
      const gate = { inFlight: false };
      const layer = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(NativeModulePath, stalledPath),
        Layer.succeed(NativeWorkerGate, gate),
      );

      const stallChannel = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeWorkerThreads.BroadcastChannel(channelName)),
        (channel) => Effect.sync(() => channel.close()),
      );
      const stalled = new Promise((resolve) => {
        stallChannel.onmessage = resolve;
      });

      const fiber = yield* Effect.forkChild(
        readWindowsFixedDrivesNative().pipe(Effect.provide(layer)),
      );
      // Time out only after the worker has started the stalled call, as a real stuck query would have.
      yield* Effect.promise(() => stalled);
      yield* TestClock.adjust("2 seconds");
      const first = yield* Fiber.join(fiber);
      expect(first).toBeNull();
      expect(gate.inFlight).toBe(true);

      // While the worker is still busy, a retry returns null immediately without spawning another one.
      const second = yield* readWindowsFixedDrivesNative().pipe(Effect.provide(layer));
      expect(second).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets a helper past its time limit end by itself", () =>
    Effect.gen(function* () {
      // Forcing a worker to end while its native library throws aborts the whole process.
      // Atomics.wait is a wait that terminate() would cut short.
      const channelName = "windows-fixed-drives-slow";
      const slowPath = yield* writeFakeKoffiModule(`
const { BroadcastChannel } = require("node:worker_threads");
const channel = new BroadcastChannel(${JSON.stringify(channelName)});
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func() {
        return () => {
          channel.postMessage("stalled");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
          channel.postMessage("finished");
          channel.close();
          return 0;
        };
      },
    };
  },
};
`);
      const gate = { inFlight: false };
      const layer = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(NativeModulePath, slowPath),
        Layer.succeed(NativeWorkerGate, gate),
      );

      const channel = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeWorkerThreads.BroadcastChannel(channelName)),
        (open) => Effect.sync(() => open.close()),
      );
      let onStalled = () => {};
      let onFinished = () => {};
      const stalled = new Promise<void>((resolve) => {
        onStalled = resolve;
      });
      const finished = new Promise<void>((resolve) => {
        onFinished = resolve;
      });
      channel.onmessage = (event) => {
        const { data } = event as { data: string };
        if (data === "stalled") onStalled();
        if (data === "finished") onFinished();
      };

      const fiber = yield* Effect.forkChild(
        readWindowsFixedDrivesNative().pipe(Effect.provide(layer)),
      );
      yield* Effect.promise(() => stalled);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(fiber)).toBeNull();
      yield* Effect.promise(() => finished);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
