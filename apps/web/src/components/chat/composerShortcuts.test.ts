import { expect, it, vi } from "vite-plus/test";

import type { ChatComposerHandle } from "./ChatComposer";
import { composerShortcutCommands } from "./composerShortcuts";

it("lets a preset key through when no preset is saved at its position", () => {
  const applyModelPreset = vi.fn((index: number) => index === 0);
  const commands = composerShortcutCommands(
    { current: { applyModelPreset } as unknown as ChatComposerHandle },
    { current: null },
  );
  const press = (command: "modelPreset.apply.1" | "modelPreset.apply.2") =>
    commands[command]?.({
      event: { repeat: false } as KeyboardEvent,
      terminalFocusOwner: null,
    });

  expect(press("modelPreset.apply.1")).not.toBe(false);
  expect(press("modelPreset.apply.2")).toBe(false);
  expect(applyModelPreset.mock.calls).toEqual([[0], [1]]);
});
