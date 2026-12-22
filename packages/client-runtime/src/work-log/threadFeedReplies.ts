import type { TurnFoldReplyEntry } from "../turnFoldReplies.ts";
import { collectTurnFoldReplies, type RewrittenReplies } from "./foldReplies.ts";
import { workEntryReplyStep, type ReplyTimelineStep } from "./questionLeadIns.ts";
import { restatedFinalAnswerIds, type FinalAnswerCandidate } from "./replacedReplies.ts";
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

function finalAnswerCandidates(entry: ThreadFeedEntry): FinalAnswerCandidate[] {
  if (entry.type === "sent-message") {
    return [{ id: entry.id, runId: entry.runId, text: entry.text, finalAnswer: false, sent: true }];
  }
  if (entry.type !== "message" || entry.message.role !== "assistant") return [];
  const item = entry.message.projectedItem?.item;
  return [
    {
      id: entry.id,
      runId: entry.message.runId,
      text: entry.message.text,
      finalAnswer: item?.type === "assistant_message" && item.phase === "final_answer",
      sent: false,
    },
  ];
}

export function restatedFeedAnswerIds(feed: ReadonlyArray<ThreadFeedEntry>): ReadonlySet<string> {
  return restatedFinalAnswerIds(feed.flatMap(finalAnswerCandidates));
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
 * again to `rewritten`.
 */
export function selectRetainedFeedReplyIds(
  entries: ReadonlyArray<ThreadFeedEntry>,
  replies: ReadonlyArray<TurnFoldReplyEntry>,
  rewritten: RewrittenReplies,
): ReadonlySet<string> {
  return collectTurnFoldReplies(
    replies,
    entries.flatMap(feedEntryReplySteps),
    restatedFeedAnswerIds(entries),
    rewritten,
  );
}
