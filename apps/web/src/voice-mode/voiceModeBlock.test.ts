import { expect, it } from "vite-plus/test";

import { voiceModeBlock } from "./voiceModeBlock";

const ready = {
  destinationChosen: true,
  offersSetup: false,
  off: false,
  rawAudio: false,
  editorDisabled: false,
  otherRecording: false,
  modelMissing: false,
  unsupported: null,
  connected: true,
};

it("sends to Voice settings only when no destination was ever chosen", () => {
  expect(voiceModeBlock(ready)).toBeNull();
  expect(
    voiceModeBlock({ ...ready, destinationChosen: false, offersSetup: true, connected: false }),
  ).toEqual({ kind: "setup" });
});

it.each([
  { case: "a reconnect", change: { connected: false }, reason: /not connected yet/ },
  {
    case: "settings that are not read yet",
    change: { destinationChosen: false },
    reason: /not connected yet/,
  },
  {
    case: "transcription switched off",
    change: { destinationChosen: false, off: true, connected: false },
    reason: /is off/,
  },
  { case: "a missing model", change: { modelMissing: true }, reason: /not downloaded/ },
  {
    case: "a service that cannot transcribe",
    change: { unsupported: "No GPU.", connected: false },
    reason: /No GPU/,
  },
])("names the reason for $case and stays in the thread", ({ change, reason }) => {
  expect(voiceModeBlock({ ...ready, ...change })).toEqual({
    kind: "unavailable",
    reason: expect.stringMatching(reason),
  });
});
