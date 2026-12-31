import { expect, it } from "vite-plus/test";

import {
  transitionVoiceMode,
  VOICE_MODE_OFF,
  type VoiceModeEvent,
  type VoiceModeState,
  type VoiceModeTurn,
} from "./machine.ts";

const complete: VoiceModeTurn = { runId: "a", status: "completed", request: null };

function loop(turn: VoiceModeTurn) {
  let state: VoiceModeState = VOICE_MODE_OFF;
  function step(event: VoiceModeEvent) {
    const next = transitionVoiceMode(state, event);
    state = next.state;
    return next;
  }
  step({ type: "enable", at: 0, threadKey: "thread", turn });
  return step;
}

it("suspends listening when a question arrives for the same run", () => {
  const step = loop(complete);
  const turn = { ...complete, request: "input" } as const;
  const paused = step({ type: "turn", at: 1, turn });
  expect(paused.effects).toEqual([{ type: "cancel-listening" }]);
  expect(paused.state).toMatchObject({ phase: "paused", reason: "input" });
  expect(step({ type: "turn", at: 2, turn: complete }).effects).toEqual([
    { type: "find-reply", runId: "a" },
  ]);
});

it("blocks a late reply if approval arrives during lookup", () => {
  const step = loop({ ...complete, status: "running" });
  step({ type: "turn", at: 1, turn: complete });
  step({ type: "turn", at: 2, turn: { ...complete, request: "approval" } });
  const result = step({ type: "reply", at: 3, runId: "a", reply: null, voice: true });
  expect(result.effects).toEqual([]);
  expect(result.state).toMatchObject({ phase: "paused", reason: "approval" });
});

it("keeps the microphone closed for a request without a latest run", () => {
  const step = loop({ runId: null, status: null, request: "input" });
  expect(step({ type: "tick", at: 1 }).state.phase).toBe("paused");
});

it("waits for an existing reading before opening the microphone", () => {
  const effects = transitionVoiceMode(VOICE_MODE_OFF, {
    type: "enable",
    at: 0,
    threadKey: "thread",
    turn: complete,
  }).effects;
  expect(effects).toEqual([{ type: "start-listening", attempt: 1 }]);
  const step = loop(complete);
  const reading = step({
    type: "reading",
    at: 1,
    reading: { id: "manual", status: "playing" },
  });
  expect(reading.state.phase).toBe("speaking");
  expect(step({ type: "reading", at: 2, reading: { id: null, status: "idle" } }).effects).toEqual([
    { type: "start-listening", attempt: 2 },
  ]);
});

it("leaves an existing manual take alone when a running turn prevents listening", () => {
  const result = transitionVoiceMode(VOICE_MODE_OFF, {
    type: "enable",
    at: 0,
    threadKey: "thread",
    turn: { ...complete, status: "running" },
    dictating: true,
  });
  expect(result.effects).toEqual([]);
  expect(result.state.phase).toBe("off");
});

it("does not submit when meter updates stall during speech", () => {
  const step = loop(complete);
  step({
    type: "dictation",
    at: 0,
    dictation: { phase: "recording", errorCode: null, sendQueued: false },
  });
  const sample = (at: number, level: number) =>
    step({ type: "sample", at, level, previewLength: 0 });
  sample(0, 0);
  sample(50, 0.5);
  sample(350, 0.5);
  expect(step({ type: "tick", at: 2_000 }).effects).toEqual([]);
  sample(2_050, 0.5);
  expect(sample(3_300, 0).effects).toEqual([{ type: "submit" }]);
});
