import { describe, expect, it, vi } from "vite-plus/test";

import type { ReplyTimelineStep } from "./questionLeadIns.js";
import { replacedReplyIds, restatedFinalAnswers, showUncopiedAnswers } from "./replacedReplies.js";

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

describe("restatedFinalAnswers", () => {
  const answer = "The parser broke on line four and two tests fail on the old fixture.";
  const candidate = (
    id: string,
    runId: string,
    text: string,
    finalAnswer: boolean,
    sent = false,
  ) => ({ kind: "reply" as const, id, runId, text, finalAnswer, sent, completed: true });
  const restatedFinalAnswerIds = (steps: Parameters<typeof restatedFinalAnswers>[0]) =>
    new Set(restatedFinalAnswers(steps).keys());
  const stopHook = { kind: "stop-hook" as const, runId: "run-1" };
  const userMessage = { kind: "user" as const, runId: "run-1" };
  const reworded = "Line four broke the parser, and two tests fail on the old fixture.";

  it("reads each reply's words once however many replies it compares them with", () => {
    const steps = Array.from({ length: 10 }, (_, index) =>
      candidate(`r${index}`, "run-1", `Answer ${index} covers part ${index} alone.`, true),
    );
    // Splitting a text into word pairs lowercases it once.
    const lowered = vi.spyOn(String.prototype, "toLowerCase");
    restatedFinalAnswers(steps);
    const reads = lowered.mock.calls.length;
    lowered.mockRestore();
    expect(reads).toBe(10);
  });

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

  it("marks a final answer reworded after a Stop hook sent it back", () => {
    const first = candidate("a", "run-1", answer, true);
    const last = candidate("b", "run-1", reworded, false);
    expect([...restatedFinalAnswerIds([first, stopHook, last])]).toEqual(["a"]);
    expect(restatedFinalAnswerIds([first, last]).size).toBe(0);
  });

  it("keeps a sent-back final answer when only a short note or an unrelated text follows", () => {
    for (const text of ["Two tests fail.", "Moved on to the docs, which now cover setup."]) {
      expect(
        restatedFinalAnswerIds([
          candidate("a", "run-1", answer, true),
          stopHook,
          candidate("b", "run-1", text, false),
        ]).size,
      ).toBe(0);
    }
  });

  it("keeps a sent-back final answer when the similar reply answers a later user message", () => {
    expect(
      restatedFinalAnswerIds([
        candidate("a", "run-1", answer, true),
        stopHook,
        userMessage,
        candidate("b", "run-1", reworded, false),
      ]).size,
    ).toBe(0);
  });

  it("keeps a sent-back final answer when a user message without a run came since", () => {
    expect(
      restatedFinalAnswerIds([
        candidate("a", "run-1", answer, true),
        stopHook,
        { kind: "user", runId: null },
        candidate("b", "run-1", reworded, false),
      ]).size,
    ).toBe(0);
  });

  it("keeps a final answer whose later copy was cut off or still streams", () => {
    for (const text of [reworded, answer]) {
      expect(
        restatedFinalAnswerIds([
          candidate("a", "run-1", answer, true),
          stopHook,
          { ...candidate("b", "run-1", text, false), completed: false },
        ]).size,
      ).toBe(0);
    }
  });

  it("compares a final answer only with replies that no later copy replaces", () => {
    const middle = "Two tests fail on line four of the config loader, which reads the wrong key.";
    const last = "The config loader reads the wrong key, so I renamed it and reran everything.";
    const chain = [
      candidate("a", "run-1", answer, true),
      stopHook,
      candidate("b", "run-1", middle, true),
      stopHook,
    ];
    expect([...restatedFinalAnswerIds(chain.slice(0, 3))]).toEqual(["a"]);
    expect([...restatedFinalAnswerIds([...chain, candidate("c", "run-1", last, false)])]).toEqual([
      "b",
    ]);
  });

  it("keeps a final answer whose copy is a sent report that a later reply replaces", () => {
    expect(
      restatedFinalAnswerIds([
        candidate("a", "run-1", answer, true),
        stopHook,
        candidate("b", "run-1", `${reworded} The config loader reads the wrong key.`, false, true),
        candidate(
          "c",
          "run-1",
          "The config loader reads the wrong key, so I renamed it. Done.",
          false,
        ),
      ]).size,
    ).toBe(0);
  });

  it("hides a restated final answer only beside a copy in view", () => {
    const restated = new Map([["a", "b"]]);
    const hiddenOf = (hidden: ReadonlyArray<string>, entries: ReadonlyArray<string>) => {
      const ids = new Set(hidden);
      showUncopiedAnswers(
        ids,
        entries.map((id) => ({ id })),
        restated,
      );
      return [...ids];
    };
    expect(hiddenOf(["a", "b"], ["a", "b"])).toEqual(["b"]);
    expect(hiddenOf(["a"], ["a", "b"])).toEqual(["a"]);
    expect(hiddenOf(["a"], ["a"])).toEqual([]);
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
