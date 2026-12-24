import { isStopHookNotice } from "@t3tools/shared/turnFoldReplies";

import type { TurnFoldReplyEntry } from "../turnFoldReplies.ts";
import { collectTurnFoldReplies, type RewrittenReplies } from "./foldReplies.ts";
import { workEntryReplyStep, type ReplyTimelineStep } from "./questionLeadIns.ts";
import { restatedFinalAnswers, type FinalAnswerStep } from "./replacedReplies.ts";
import type { ThreadFeedEntry } from "./threadFeed.ts";

const replacedReplyRowsCache = new WeakMap<ThreadFeedEntry, ThreadFeedEntry>();

/** The entry as a reply that renders collapsed until its group is expanded. */
export function replacedReplyRow(
  entry: ThreadFeedEntry,
  expandedWorkGroupIds: ReadonlySet<string>,
): ThreadFeedEntry {
  const groupId = `replaced-reply:${entry.id}`;
  const expanded = expandedWorkGroupIds.has(groupId);
  const cached = replacedReplyRowsCache.get(entry);
  if (cached?.replacedReply?.expanded === expanded) return cached;
  const row = { ...entry, replacedReply: { groupId, expanded } };
  replacedReplyRowsCache.set(entry, row);
  return row;
}

function finalAnswerSteps(entry: ThreadFeedEntry): FinalAnswerStep[] {
  if (entry.type === "sent-message") {
    const { id, runId, text } = entry;
    return [{ kind: "reply", id, runId, text, finalAnswer: false, sent: true, completed: true }];
  }
  if (entry.type === "activity-group") {
    return entry.activities.flatMap(({ workEntry, projectedItem: { item } }): FinalAnswerStep[] => {
      if (isStopHookNotice(item)) return [{ kind: "stop-hook", runId: item.runId }];
      return workEntry.questionAnswer === undefined ? [] : [{ kind: "user", runId: item.runId }];
    });
  }
  if (entry.type !== "message") return [];
  if (entry.message.role === "user") return [{ kind: "user", runId: entry.message.runId }];
  if (entry.message.role !== "assistant") return [];
  const item = entry.message.projectedItem?.item;
  return [
    {
      kind: "reply",
      id: entry.id,
      runId: entry.message.runId,
      text: entry.message.text,
      finalAnswer: item?.type === "assistant_message" && item.phase === "final_answer",
      sent: false,
      completed: !entry.message.streaming && (item === undefined || item.status === "completed"),
    },
  ];
}

/** Reads the feed before tool visibility filters it, so a hidden answered question still counts. */
export function restatedFeedAnswers(
  feed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlyMap<string, string> {
  return restatedFinalAnswers(feed.flatMap(finalAnswerSteps));
}

function feedEntryReplySteps(entry: ThreadFeedEntry): ReadonlyArray<ReplyTimelineStep> {
  if (entry.type === "message" && entry.message.role === "assistant") {
    return [{ kind: "reply", id: entry.id, text: entry.message.text }];
  }
  if (entry.type === "sent-message") {
    return [{ kind: "reply", id: entry.id, text: entry.text, sent: true }];
  }
  if (entry.type === "activity-group") {
    return entry.activities.map((activity) =>
      workEntryReplyStep(activity.workEntry, activity.projectedItem.item, activity.id),
    );
  }
  return [{ kind: "other" }];
}

/**
 * Replies of one settled run that stay in view when it folds. Adds the ones the agent wrote
 * again to `rewritten`. `restatedFinals` comes from the whole feed, since a run's entries leave
 * out the user's messages.
 */
export function selectRetainedFeedReplyIds(
  entries: ReadonlyArray<ThreadFeedEntry>,
  replies: ReadonlyArray<TurnFoldReplyEntry>,
  restatedFinals: ReadonlyMap<string, string>,
  rewritten: RewrittenReplies,
): ReadonlySet<string> {
  return collectTurnFoldReplies(
    replies,
    entries.flatMap(feedEntryReplySteps),
    restatedFinals,
    rewritten,
  );
}
