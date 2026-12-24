import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ComposerSpeechControls, ComposerSpeechNotice } from "./ComposerSpeechButton";

const RETRYING: VoiceInputState = {
  phase: "transcribing",
  error: null,
  errorAction: null,
  retrying: { message: "Live transcription stopped responding.", failures: 1 },
};

function actions() {
  return {
    onStart: vi.fn(),
    onStop: vi.fn(),
    onCancel: vi.fn(),
    onCancelDownload: vi.fn(),
    onSkipPostProcessing: vi.fn(),
  };
}

it.each([
  ["floating notice", ComposerSpeechNotice],
  ["text-field controls", ComposerSpeechControls],
] as const)(
  "shows a retrying take in the %s and gives it up only by its button",
  async (_, View) => {
    const on = actions();
    await using _screen = await render(<View state={RETRYING} download={null} {...on} />);
    await expect.element(page.getByRole("status")).toHaveTextContent("Retrying…");
    expect(on.onCancel).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Discard recording" }).click();
    expect(on.onCancel).toHaveBeenCalledOnce();
  },
);

it.each([
  [true, "Retry transcription", "Discard recording"],
  [false, "Record again", "Dismiss voice input error"],
] as const)("names what each button does when the audio is kept: %s", async (kept, name, close) => {
  const on = actions();
  const state: VoiceInputState = {
    phase: "error",
    error: "Add an API key.",
    errorAction: "retry",
    errorCode: "transcription-failed",
    ...(kept ? { recordingKept: true } : {}),
  };
  await using _screen = await render(
    <ComposerSpeechNotice state={state} download={null} {...on} />,
  );
  await page.getByRole("button", { name }).click();
  expect(on.onStart).toHaveBeenCalledOnce();
  await page.getByRole("button", { name: close }).click();
  expect(on.onCancel).toHaveBeenCalledOnce();
});
