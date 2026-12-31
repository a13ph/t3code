import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { ComposerVoiceModeStatus } from "./ComposerVoiceMode";
import * as mode from "./voiceModeStore";

vi.mock("./voiceModeStore", () => ({
  pressVoiceMode: vi.fn(() => Symbol()),
  releaseVoiceMode: vi.fn(),
  cancelVoicePress: vi.fn(),
}));

it("requires the same physical key to release a recording", async () => {
  const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));
  await using screen = await render(
    <ComposerVoiceModeStatus
      threadRef={ref}
      voiceMode={{ phase: "ready", text: "", threadKey: scopedThreadKey(ref) }}
    />,
  );
  const button = screen.getByRole("button", { name: "Hold to speak, release to send" }).element();
  const key = (type: string, code: string, repeat = false) =>
    button.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: "Enter", code, repeat }));
  key("keydown", "Enter");
  key("keydown", "Enter", true);
  key("keydown", "NumpadEnter");
  key("keyup", "NumpadEnter");
  expect(mode.pressVoiceMode).toHaveBeenCalledOnce();
  expect(mode.releaseVoiceMode).not.toHaveBeenCalled();
  key("keyup", "Enter");
  expect(mode.releaseVoiceMode).toHaveBeenCalledOnce();
});
