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
