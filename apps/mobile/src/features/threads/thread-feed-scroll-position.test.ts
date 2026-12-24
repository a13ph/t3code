import { describe, expect, it } from "vite-plus/test";
import {
  resolveThreadFeedReflowAnchor,
  resolveThreadFeedSubmissionAnchor,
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
  // What the chat screen keeps after each send.
  const send = (before: { held: boolean; readerAway: boolean }, isAtEnd: boolean) => {
    const shown = threadFeedShowsSubmission({ ...before, isAtEnd });
    return { shown, after: { held: true, readerAway: !shown } };
  };
  const opened = { held: false, readerAway: false };

  it("shows a message sent from the end", () => {
    expect(send(opened, true).shown).toBe(true);
  });

  it("shows a second message sent while the reply grows past the end", () => {
    expect(send(send(opened, true).after, false).shown).toBe(true);
  });

  it("stays put for every message of a row sent from an older turn", () => {
    const first = send(opened, false);
    const second = send(first.after, false);
    const third = send(second.after, false);
    expect([first.shown, second.shown, third.shown]).toEqual([false, false, false]);
  });

  it("stays put once the reader scrolls away from a shown message", () => {
    const { after } = send(opened, true);
    expect(send({ ...after, readerAway: true }, false).shown).toBe(false);
  });

  it("shows a message again once the reader is back at the end", () => {
    expect(send({ held: true, readerAway: true }, true).shown).toBe(true);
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
