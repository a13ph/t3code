import type { TurnFoldReplyEntry } from "@t3tools/shared/turnFoldReplies";
import { describe, expect, it, vi } from "vite-plus/test";

import { selectTurnFoldReplies } from "./foldReplies.js";
import type { ReplyTimelineStep } from "./questionLeadIns.js";

const report = "The parser broke on line four and two tests fail in the suite.";
const refused: ReplyTimelineStep = { kind: "refused-question" };
const other: ReplyTimelineStep = { kind: "other" };
const reply = (id: string, text: string): ReplyTimelineStep => ({ kind: "reply", id, text });
const select = (...steps: ReplyTimelineStep[]) =>
  selectTurnFoldReplies(
    steps.map((step): TurnFoldReplyEntry =>
      step.kind === "reply"
        ? { kind: "assistant", id: step.id, text: step.text }
        : { kind: "work" },
    ),
    steps,
    new Map(),
  );

describe("selectTurnFoldReplies", () => {
  it("folds a refused question's lead-in behind a rewording only when that asks again", () => {
    const reworded = "The parser broke on line four, so I moved on to the docs.";
    const ended = select(reply("a", report), refused, reply("b", reworded));
    expect([...ended.retainedIds]).toEqual(["a"]);

    const asked = select(reply("a", report), refused, reply("b", reworded), {
      kind: "question-request",
      id: "request",
    });
    expect([...asked.retainedIds]).toEqual(["b", "request"]);
    expect([...asked.restatedIds]).toEqual(["a"]);
  });

  it("reads each reply's words once across a turn of refused questions", () => {
    const steps = Array.from({ length: 6 }, (_, index) => [
      reply(`r${index}`, `Answer ${index} covers part ${index} alone.`),
      refused,
    ]).flat();
    // Splitting a text into word pairs lowercases it once.
    const lowered = vi.spyOn(String.prototype, "toLowerCase");
    select(...steps);
    const reads = lowered.mock.calls.length;
    lowered.mockRestore();
    expect(reads).toBe(6);
  });

  it("keeps a refused question's lead-in when its copy is itself replaced", () => {
    const folded = select(
      reply("a", report),
      refused,
      other,
      reply("b", `Summary: two faults\n${report}`),
      other,
      reply("c", "Summary: two faults\nBoth are fixed."),
    );
    expect([...folded.replacedIds]).toEqual(["b", "a"]);
    expect([...folded.retainedIds]).toEqual(["a"]);
  });

  it("folds a refused question's lead-in only when a copy of it stays in view", () => {
    const folded = select(reply("a", report), refused, reply("b", report), other, reply("c", "Ok"));
    expect([...folded.retainedIds]).toEqual(["a"]);

    const restated = select(reply("a", report), refused, other, reply("b", report));
    expect([...restated.retainedIds]).toEqual([]);
    expect([...restated.restatedIds]).toEqual(["a"]);
  });

  it("keeps a sent report whose only copy is a final answer that folds", () => {
    const sent: ReplyTimelineStep = { kind: "reply", id: "sent", text: report, sent: true };
    const steps = [sent, other, reply("first", report), other, reply("last", "Both are fixed.")];
    const replies = steps.map((step): TurnFoldReplyEntry =>
      step.kind === "reply"
        ? {
            kind: "assistant",
            id: step.id,
            text: step.text,
            ...(step.id === "first" ? { phase: "final_answer" as const } : {}),
          }
        : { kind: "work" },
    );
    expect([...selectTurnFoldReplies(replies, steps, new Map()).restatedIds]).toEqual(["sent"]);
    expect([
      ...selectTurnFoldReplies(replies, steps, new Map([["first", "last"]])).restatedIds,
    ]).toEqual([]);
  });

  it("folds a sent report that the turn's last reply repeats, not one it only starts like", () => {
    const sent: ReplyTimelineStep = { kind: "reply", id: "sent", text: report, sent: true };
    expect([...select(sent, other, reply("last", report)).restatedIds]).toEqual(["sent"]);
    const answered = select(
      sent,
      { kind: "question-request", id: "question" },
      other,
      reply("last", report),
    );
    expect([...answered.retainedIds]).toEqual(["question"]);
    expect([...answered.restatedIds]).toEqual(["sent"]);
    const start = "The parser broke on line four, so I moved on.";
    expect([...select(sent, other, reply("last", start)).restatedIds]).toEqual([]);
  });

  it("keeps a sent report whose only copy folds as a replaced reply", () => {
    const folded = select(
      { kind: "reply", id: "sent", text: report, sent: true },
      other,
      reply("copy", `Summary: two faults\n${report}`),
      other,
      reply("last", "Summary: two faults\nBoth are fixed."),
    );
    expect([...folded.replacedIds]).toEqual(["copy"]);
    expect([...folded.restatedIds]).toEqual([]);
  });
});
