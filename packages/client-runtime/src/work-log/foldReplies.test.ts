import type { TurnFoldReplyEntry } from "@t3tools/shared/turnFoldReplies";
import { describe, expect, it } from "vite-plus/test";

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
    expect([...asked.restatedLeadInIds]).toEqual(["a"]);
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
    expect([...restated.restatedLeadInIds]).toEqual(["a"]);
  });
});
