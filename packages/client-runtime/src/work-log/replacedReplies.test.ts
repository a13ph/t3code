import { describe, expect, it } from "vite-plus/test";

import type { ReplyTimelineStep } from "./questionLeadIns.js";
import { replacedReplyIds, restatedFinalAnswerIds } from "./replacedReplies.js";

const reply = (id: string, text: string): ReplyTimelineStep => ({ kind: "reply", id, text });
const reasoning: ReplyTimelineStep = { kind: "reasoning" };
const refused: ReplyTimelineStep = { kind: "refused-question" };
const other: ReplyTimelineStep = { kind: "other" };

describe("replacedReplyIds", () => {
  it("marks the lead-in of a refused question, across reasoning", () => {
    expect([
      ...replacedReplyIds([reply("a", "Report"), reasoning, refused, reply("b", "Report again")]),
    ]).toEqual(["a"]);
  });

  it("keeps a reply that other work follows before the refused question", () => {
    expect(replacedReplyIds([reply("a", "Report"), other, refused, reply("b", "x")]).size).toBe(0);
  });

  it("marks an earlier reply whose first line a later reply repeats", () => {
    expect([
      ...replacedReplyIds([
        reply("a", "\n  Summary: done  \nold body"),
        other,
        reply("b", "Something else"),
        reply("c", "Summary: done\nnew body"),
      ]),
    ]).toEqual(["a"]);
  });

  it("never marks the last reply", () => {
    expect(replacedReplyIds([reply("a", "Report"), refused]).size).toBe(0);
  });
});

describe("restatedFinalAnswerIds", () => {
  const answer = "The parser broke on line four and two tests fail on the old fixture.";
  const candidate = (
    id: string,
    runId: string,
    text: string,
    finalAnswer: boolean,
    sent = false,
  ) => ({ id, runId, text, finalAnswer, sent });

  it("marks a final answer that a later reply of its run restates", () => {
    expect([
      ...restatedFinalAnswerIds([
        candidate("a", "run-1", answer, true),
        candidate("b", "run-1", `Summary: two fixes.\n${answer}`, false),
      ]),
    ]).toEqual(["a"]);
  });

  it("keeps a final answer restated only by another run or not restated", () => {
    expect(
      restatedFinalAnswerIds([
        candidate("a", "run-1", answer, true),
        candidate("b", "run-2", answer, false),
        candidate("c", "run-1", "Fixed the fixture instead.", false),
      ]).size,
    ).toBe(0);
  });

  it("keeps a final answer whose only restatement folds away before the last reply", () => {
    expect(
      restatedFinalAnswerIds([
        candidate("a", "run-1", answer, true),
        candidate("b", "run-1", answer, false),
        candidate("c", "run-1", "Done.", false),
      ]).size,
    ).toBe(0);
  });

  it("marks a final answer restated by a later final answer or a sent report", () => {
    for (const [final, sent] of [
      [true, false],
      [false, true],
    ] as const) {
      expect([
        ...restatedFinalAnswerIds([
          candidate("a", "run-1", answer, true),
          candidate("b", "run-1", answer, final, sent),
          candidate("c", "run-1", "Done.", false),
        ]),
      ]).toEqual(["a"]);
    }
  });

  it("marks only final answers", () => {
    expect(
      restatedFinalAnswerIds([
        candidate("a", "run-1", answer, false),
        candidate("b", "run-1", answer, false),
      ]).size,
    ).toBe(0);
  });
});
