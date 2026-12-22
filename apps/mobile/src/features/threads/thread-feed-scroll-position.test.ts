import { describe, expect, it } from "vite-plus/test";
import {
  resolveThreadFeedReflowAnchor,
  resolveThreadFeedSubmissionAnchor,
  type ThreadFeedHold,
  threadFeedShowsSubmission,
} from "./thread-feed-scroll-position";

describe("resolveThreadFeedSubmissionAnchor", () => {
  it("anchors the first user message in a thread", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "first-message",
        hasStartedTurn: false,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBe("first-message");
  });

  // regression: #7897 stop pushing follow-up messages to the top
  it("does not anchor a thread that has already started a turn", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "second-message",
        hasStartedTurn: true,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBeNull();
  });
});

describe("threadFeedShowsSubmission", () => {
  const threadKey = "thread";
  // What the chat screen keeps after each send.
  const send = (hold: ThreadFeedHold | null, isAtEnd: boolean) => {
    const shown = threadFeedShowsSubmission({ hold, threadKey, isAtEnd });
    return { shown, hold: { threadKey, readerAway: !shown } };
  };

  it("shows a message sent from the end", () => {
    expect(send(null, true).shown).toBe(true);
  });

  it("shows a second message sent while the reply grows past the end", () => {
    expect(send(send(null, true).hold, false).shown).toBe(true);
  });

  it("stays put for every message of a row sent from an older turn", () => {
    const first = send(null, false);
    const second = send(first.hold, false);
    const third = send(second.hold, false);
    expect([first.shown, second.shown, third.shown]).toEqual([false, false, false]);
  });

  it("stays put once the reader scrolls away from a shown message", () => {
    const { hold } = send(null, true);
    expect(send({ ...hold, readerAway: true }, false).shown).toBe(false);
  });

  it("ignores the hold of another thread", () => {
    expect(send({ threadKey: "other", readerAway: false }, false).shown).toBe(false);
  });
});

describe("resolveThreadFeedReflowAnchor", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const positions = [0, 100, 2100];
  const sizes = [100, 2000, 50];
  const state = {
    start: 0,
    end: 2,
    positionAtIndex: (index: number) => positions[index]!,
    sizeAtIndex: (index: number) => sizes[index]!,
  };

  // regression: #45206 width changes anchor the passage under the reading line, not a row's top
  it("anchors the reading line's place inside a long row whose top is off screen", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 1600)).toEqual({
      key: "b",
      ratio: 0.75,
      size: 2000,
    });
  });

  it("finds no anchor when the reading line is past the visible rows", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 2150)).toBeUndefined();
  });
});
