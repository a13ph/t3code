import { type M, mSource } from "gt-i18n";

import type { ThreadFeedEntry } from "./threadFeed.ts";
import {
  questionAnswerItems,
  userInputRequestQuestions,
  type QuestionAnswerItem,
} from "./userInput.ts";

/**
 * What the user answered, when the group is an answered question. Clients draw it as the
 * user's own reply, so the turn reads as split there; any other group gives null.
 */
export function threadFeedQuestionAnswers(
  entry: Extract<ThreadFeedEntry, { readonly type: "activity-group" }>,
  resolve: M = mSource,
): ReadonlyArray<QuestionAnswerItem> | null {
  if (entry.answerShownAsMessage) return null;
  const activity = entry.activities.length === 1 ? entry.activities[0] : undefined;
  if (activity?.workEntry.questionAnswer === undefined) return null;
  const answers = questionAnswerItems(
    activity.workEntry.questionAnswer,
    userInputRequestQuestions(activity.projectedItem.item),
    resolve,
  );
  return answers.length > 0 ? answers : null;
}

const answerShownAsMessageEntries = new WeakMap<ThreadFeedEntry, ThreadFeedEntry>();
const answerShownAsMessageFeeds = new WeakMap<
  ReadonlyArray<ThreadFeedEntry>,
  ReadonlyArray<ThreadFeedEntry>
>();

/**
 * Marks each answered question whose answer the feed also shows as its own message (an answer
 * sent after its run ended starts a later run), so clients draw the answer once. The same feed
 * gives the same marked feed, so an unchanged feed keeps the screen's props equal.
 */
export function markAnswersShownAsMessages(
  feed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlyArray<ThreadFeedEntry> {
  const cached = answerShownAsMessageFeeds.get(feed);
  if (cached !== undefined) return cached;
  const marked = markAnswersShownAsMessagesUncached(feed);
  answerShownAsMessageFeeds.set(feed, marked);
  return marked;
}

function markAnswersShownAsMessagesUncached(
  feed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlyArray<ThreadFeedEntry> {
  const answerMessageIds = new Set<string>();
  for (const entry of feed) {
    if (entry.type === "message" && entry.id.startsWith("async-answer:")) {
      answerMessageIds.add(entry.id);
    }
  }
  if (answerMessageIds.size === 0) return feed;
  let marked = false;
  const next = feed.map((entry) => {
    if (entry.type !== "activity-group" || entry.activities.length !== 1) return entry;
    const requestId = entry.activities[0]!.workEntry.questionAnswer?.requestId;
    if (requestId === undefined || !answerMessageIds.has(`async-answer:${requestId}`)) {
      return entry;
    }
    marked = true;
    let copy = answerShownAsMessageEntries.get(entry);
    if (copy === undefined) {
      copy = { ...entry, answerShownAsMessage: true };
      answerShownAsMessageEntries.set(entry, copy);
    }
    return copy;
  });
  return marked ? next : feed;
}
