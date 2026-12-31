import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { chooseAudioDestination } from "../speech/voiceConsent";
import { toastManager } from "../components/ui/toast";
import {
  ComposerVoiceModeButton,
  ComposerVoiceModeStatus,
  useComposerVoiceMode,
} from "./ComposerVoiceMode";
import * as mode from "./voiceModeStore";

vi.mock("./voiceModeStore", () => ({
  pressVoiceMode: vi.fn(() => Symbol()),
  releaseVoiceMode: vi.fn(),
  cancelVoicePress: vi.fn(),
  subscribeVoiceMode: () => () => {},
  getVoiceModeView: vi.fn(),
}));

const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));
type ShownView = Extract<mode.VoiceModeView, { canHold: boolean }>;

function shownView(change: Partial<ShownView> = {}): ShownView {
  return {
    phase: "ready",
    text: "",
    threadKey: scopedThreadKey(ref),
    canHold: true,
    blocked: null,
    heldBack: null,
    refusal: null,
    waits: false,
    unconfirmed: false,
    silent: false,
    ...change,
  };
}

function status(change: Partial<ShownView> = {}) {
  return (
    <ComposerVoiceModeStatus threadRef={ref} voiceMode={shownView(change)} shortcutLabel={null} />
  );
}

const key = (target: Element, type: string, code: string, repeat = false) =>
  target.dispatchEvent(
    new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      key: code === "Space" ? " " : "Enter",
      code,
      repeat,
    }),
  );

it("requires the same physical key to release a recording", async () => {
  vi.clearAllMocks();
  await using screen = await render(status());
  const button = screen.getByRole("button", { name: "Hold to speak, release to send" }).element();
  key(button, "keydown", "Enter");
  key(button, "keydown", "Enter", true);
  key(button, "keydown", "NumpadEnter");
  key(button, "keyup", "NumpadEnter");
  expect(mode.pressVoiceMode).toHaveBeenCalledOnce();
  expect(mode.releaseVoiceMode).not.toHaveBeenCalled();
  key(button, "keyup", "Enter");
  expect(mode.releaseVoiceMode).toHaveBeenCalledOnce();
});

it("keeps the focused hold button through a turn, so Space never reaches the draft", async () => {
  vi.clearAllMocks();
  await using screen = await render(status());
  const button = screen
    .getByRole("button", { name: "Hold to speak, release to send" })
    .element() as HTMLElement;
  button.focus();
  await screen.rerender(status({ phase: "working", canHold: false, blocked: "working" }));
  expect(document.activeElement).toBe(button);
  expect(key(button, "keydown", "Space")).toBe(false);
  expect(mode.pressVoiceMode).not.toHaveBeenCalled();
  expect(button.getAttribute("aria-description")).toBe("Wait until the agent is done.");
  await screen.rerender(status());
  key(button, "keydown", "Space");
  expect(mode.pressVoiceMode).toHaveBeenCalledOnce();
});

it("says why a hold with the dictation key records nothing", async () => {
  vi.clearAllMocks();
  using notices = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  vi.mocked(mode.getVoiceModeView).mockReturnValue(
    shownView({ phase: "working", canHold: false, blocked: "working" }),
  );
  let press: (() => symbol | null) | undefined;
  function Probe() {
    press = useComposerVoiceMode(ref)?.hold.press;
    return null;
  }
  await using _screen = await render(<Probe />);
  expect(press?.()).toBeNull();
  expect(mode.pressVoiceMode).not.toHaveBeenCalled();
  expect(notices).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ description: "Wait until the agent is done." }),
  );
});

it("shows why kept words did not go out and why they cannot go now", async () => {
  await using screen = await render(
    status({
      phase: "draft",
      text: "Ship it",
      canHold: false,
      heldBack: "turn",
      blocked: "working",
    }),
  );
  expect(screen.getByRole("status").element().textContent).toMatch(/Ship it.*moved on.*Wait/);
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
});

it("offers no voice mode once transcription is switched off", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  chooseAudioDestination(null);
  await using screen = await render(
    <ComposerVoiceModeButton
      threadRef={ref}
      voiceMode={null}
      micShown={false}
      disabled={false}
      shortcutLabel={null}
    />,
  );
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
