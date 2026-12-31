import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { definition } from "../shared/definition.ts";
import { driver } from "./driver.ts";

const encoder = new TextEncoder();

function fakeSecretTool(entries: Record<string, string>) {
  const invocations: Array<ReadonlyArray<string>> = [];
  const layer = Layer.mergeAll(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          invocations.push(args);
          const value = entries[args.at(-1) ?? ""];
          const exitCode = Effect.succeed(
            ChildProcessSpawner.ExitCode(value === undefined ? 1 : 0),
          );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(value ?? "")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
    NodeFileSystem.layer,
    NodeCrypto.layer,
  );
  return { layer, invocations };
}

describe("KeePassXC driver", () => {
  it.effect("looks each entry up by path and keeps a missing one apart", () => {
    const tool = fakeSecretTool({ "/api keys/first": " one ", "/second": "two" });
    return Effect.gen(function* () {
      const values = yield* driver.read({}, [
        "keepassxc://api keys/first",
        "keepassxc://missing",
        "keepassxc://second",
      ]);
      assert.deepStrictEqual(values, [" one ", undefined, "two"]);
      assert.deepStrictEqual(tool.invocations[0], ["lookup", "Path", "/api keys/first"]);
    }).pipe(Effect.provide(tool.layer));
  });

  it("accepts only group and title references", () => {
    assert.isTrue(definition.isReference("keepassxc://group/title"));
    for (const reference of ["--help", "keepassxc://", "keepassxc://a//b", "keepassxc://a\nb"]) {
      assert.isFalse(definition.isReference(reference), reference);
    }
  });
});
