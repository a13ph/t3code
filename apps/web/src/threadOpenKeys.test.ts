import { EnvironmentId, type KeybindingCommand, ThreadId } from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import {
  canOpenThreadWithKey,
  commandForThread,
  planThreadKeyChange,
  threadRefFromOpenCommand,
} from "./threadOpenKeys";

const PLATFORM = "Win32";
const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("one") };
const ONE = "thread.open.env:one" as KeybindingCommand;
const TWO = "thread.open.env:two" as KeybindingCommand;

describe("thread open commands", () => {
  it("names a thread and reads it back, also when the thread id holds colons", () => {
    expect(commandForThread(threadRef)).toBe(ONE);
    expect(threadRefFromOpenCommand(ONE)).toEqual(threadRef);

    const imported = { ...threadRef, threadId: ThreadId.make("thread:project:p:1") };
    expect(threadRefFromOpenCommand(commandForThread(imported))).toEqual(imported);
  });

  it("refuses an id a keybinding cannot hold and commands that open no thread", () => {
    expect(commandForThread({ ...threadRef, threadId: ThreadId.make("a b") })).toBeNull();
    expect(commandForThread({ ...threadRef, threadId: ThreadId.make("x".repeat(300)) })).toBeNull();
    for (const command of [null, "thread.jump.1", "thread.open.", "thread.open.env"]) {
      expect(threadRefFromOpenCommand(command)).toBeNull();
    }
  });
});

it("takes keys with Ctrl, Alt or Meta and function keys, never a key that types", () => {
  for (const key of ["mod+1", "ctrl+alt+j", "alt+space", "meta+x", "f8", "shift+f12"]) {
    expect(canOpenThreadWithKey(key), key).toBe(true);
  }
  for (const key of ["", "j", "shift+j", "f"]) {
    expect(canOpenThreadWithKey(key), key).toBe(false);
  }
});

describe("planThreadKeyChange", () => {
  it("replaces the thread's key and takes the new key from another thread", () => {
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+j", command: ONE },
      { key: "ctrl+k", command: TWO },
      { key: "mod+k", command: "commandPalette.toggle" },
    ]);
    // Ctrl+K and Mod+K are one key on Windows; the ordinary command keeps its rule.
    expect(planThreadKeyChange(keybindings, ONE, "mod+k", PLATFORM)).toEqual({
      save: { command: ONE, key: "mod+k", replace: { command: ONE, key: "mod+j" } },
      remove: [{ command: TWO, key: "ctrl+k" }],
    });
  });

  it("keeps the thread's condition, and removes nothing when the same key is saved again", () => {
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+j", command: ONE, when: "!terminalFocus" },
    ]);
    expect(planThreadKeyChange(keybindings, ONE, "mod+l", PLATFORM)).toEqual({
      save: {
        command: ONE,
        key: "mod+l",
        when: "!terminalFocus",
        replace: { command: ONE, key: "mod+j", when: "!terminalFocus" },
      },
      remove: [],
    });
    expect(planThreadKeyChange(keybindings, ONE, "mod+j", PLATFORM).remove).toEqual([]);
  });

  it("gives an unassigned key back without its never-true condition", () => {
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+j", command: ONE, when: "false" },
    ]);
    expect(planThreadKeyChange(keybindings, ONE, "mod+j", PLATFORM).save).toEqual({
      command: ONE,
      key: "mod+j",
      replace: { command: ONE, key: "mod+j", when: "false" },
    });
  });

  it("removes every key of the thread and leaves other threads alone", () => {
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+j", command: ONE },
      { key: "f8", command: ONE },
      { key: "mod+k", command: TWO },
    ]);
    expect(planThreadKeyChange(keybindings, ONE, null, PLATFORM)).toEqual({
      save: null,
      remove: [
        { command: ONE, key: "mod+j" },
        { command: ONE, key: "f8" },
      ],
    });
  });
});
