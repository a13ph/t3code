import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";

import { definition } from "../shared/definition.ts";

const SECRET_TOOL_BINARY = "secret-tool";
// Long enough to answer a KeePassXC access dialog, short enough not to wedge a rebuild.
const READ_TIMEOUT = Duration.seconds(45);

// A locked database matches nothing, so a lookup fails instead of prompting.
const readOne = Effect.fn("KeePassXCDriver.readOne")(function* (reference: string) {
  const path = `/${reference.slice("keepassxc://".length)}`;
  const spawnCommand = yield* resolveSpawnCommand(SECRET_TOOL_BINARY, ["lookup", "Path", path]);
  const result = yield* spawnAndCollect(
    SECRET_TOOL_BINARY,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, { shell: spawnCommand.shell }),
  );
  if (result.code !== 0) {
    yield* Effect.logWarning("Could not read secret from KeePassXC", { exitCode: result.code });
    return undefined;
  }
  // A secret is passed on verbatim; surrounding whitespace can be part of it.
  return result.stdout.trim().length > 0 ? result.stdout : undefined;
});

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  read: Effect.fn("KeePassXCDriver.read")(function* (_config, references) {
    // One deadline covers every lookup; a reference not read by then is unreadable.
    const values: Array<string | undefined> = references.map(() => undefined);
    const outcome = yield* Effect.forEach(
      references,
      (reference, index) =>
        readOne(reference).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not run secret-tool", { error: error._tag }).pipe(
              Effect.as(undefined),
            ),
          ),
          Effect.map((value) => {
            values[index] = value;
          }),
        ),
      { discard: true },
    ).pipe(Effect.timeoutOption(READ_TIMEOUT));
    if (Option.isNone(outcome)) {
      yield* Effect.logWarning("KeePassXC did not answer in time", {
        references: references.length,
      });
    }
    return values;
  }),
});
