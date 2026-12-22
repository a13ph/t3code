import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import { KeybindingCommand, ResolvedKeybindingsConfig } from "./keybindings.ts";

const decode = <S extends Schema.Top>(
  schema: S,
  input: unknown,
): Effect.Effect<Schema.Schema.Type<S>, Schema.SchemaError, never> =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

const shortcut = {
  key: "p",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
};

it.effect("drops resolved rules with commands this build does not know", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ResolvedKeybindingsConfig, [
      { command: "terminal.toggle", shortcut },
      { command: "someFuture.toggle", shortcut },
      { command: "filePicker.toggle", shortcut },
    ]);
    assert.deepEqual(
      parsed.map((rule) => rule.command),
      ["terminal.toggle", "filePicker.toggle"],
    );
  }),
);

it("takes a command that opens one thread, only with both of its ids", () => {
  const isCommand = Schema.is(KeybindingCommand);
  assert.isTrue(isCommand("thread.open.env-1:thread-1"));
  assert.isTrue(isCommand("thread.open.env:thread:project:p:1"));
  for (const command of [
    "thread.open.",
    "thread.open.env",
    "thread.open.:one",
    "thread.open.a b:c",
  ])
    assert.isFalse(isCommand(command), command);
  assert.isFalse(isCommand(`thread.open.env:${"x".repeat(300)}`));
});
