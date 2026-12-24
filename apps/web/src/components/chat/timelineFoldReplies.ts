import * as DateTime from "effect/DateTime";
import type { RunId } from "@t3tools/contracts";
import type { TurnFoldReplyEntry } from "@t3tools/client-runtime/turn-fold-replies";
import {
  collectTurnFoldReplies,
  foldedReplacedReplyIds,
  type RewrittenReplies,
} from "@t3tools/client-runtime/work-log/fold-replies";
import {
  workEntryReplyStep,
  type ReplyTimelineStep,
} from "@t3tools/client-runtime/work-log/question-lead-ins";
import {
  restatedFinalAnswers,
  type FinalAnswerStep,
} from "@t3tools/client-runtime/work-log/replaced-replies";
import { isStopHookNotice } from "@t3tools/shared/turnFoldReplies";

import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import type { MessagesTimelineRow, TimelineLatestRun } from "./MessagesTimeline.logic";

function finalAnswerSteps(entry: TimelineEntry): FinalAnswerStep[] {
  if (entry.kind === "sent-message") {
    const { id, runId, text } = entry;
    return [{ kind: "reply", id, runId, text, finalAnswer: false, sent: true, completed: true }];
  }
  if (entry.kind === "work") {
    const runId = entry.entry.runId ?? null;
    if (isStopHookNotice(entry.entry.projectedItem?.item)) return [{ kind: "stop-hook", runId }];
    return entry.entry.questionAnswer === undefined ? [] : [{ kind: "user", runId }];
  }
  if (entry.kind !== "message") return [];
  if (entry.message.role === "user") return [{ kind: "user", runId: entry.message.runId ?? null }];
  if (entry.message.role !== "assistant") return [];
  const item = entry.projectedItem?.item;
  const finalAnswer = item?.type === "assistant_message" && item.phase === "final_answer";
  // A replaced attempt folds whole unless it keeps a reply, so only its final answers stay in view.
  const foldsWithAttempt = !finalAnswer && entry.attempt?.status === "superseded";
  return [
    {
      kind: "reply",
      id: entry.id,
      runId: entry.message.runId ?? null,
      text: entry.message.text,
      finalAnswer,
      sent: false,
      completed:
        !entry.message.streaming &&
        (item === undefined || item.status === "completed") &&
        !foldsWithAttempt,
    },
  ];
}

/** Reads entries before tool visibility filters them, so a hidden answered question still counts. */
export function restatedFinalReplies(
  entries: ReadonlyArray<TimelineEntry>,
): ReadonlyMap<string, string> {
  return restatedFinalAnswers(entries.flatMap(finalAnswerSteps));
}

/** The entry as the question lead-in rules read it. */
function timelineEntryReplyStep(entry: TimelineEntry): ReplyTimelineStep {
  if (entry.kind === "message" && entry.message.role === "assistant") {
    return { kind: "reply", id: entry.id, text: entry.message.text };
  }
  if (entry.kind === "work") {
    return workEntryReplyStep(entry.entry, entry.entry.projectedItem?.item, entry.id);
  }
  if (entry.kind === "sent-message") {
    return { kind: "reply", id: entry.id, text: entry.text, sent: true };
  }
  return { kind: "other" };
}

/**
 * Replies of one settled turn that stay in view when it folds. Adds the ones the agent wrote
 * again to `rewritten`. A blank reply says nothing, so the rules never see it.
 * `restatedFinals` comes from the whole timeline, since a turn's entries leave out the
 * Stop hook notice.
 */
export function selectRetainedReplyIds(
  entries: ReadonlyArray<TimelineEntry>,
  replies: ReadonlyArray<TurnFoldReplyEntry>,
  isBlankReply: (message: ChatMessage) => boolean,
  restatedFinals: ReadonlyMap<string, string>,
  rewritten: RewrittenReplies,
): ReadonlySet<string> {
  const steps = entries
    .filter((entry) => entry.kind !== "message" || !isBlankReply(entry.message))
    .map(timelineEntryReplyStep);
  return collectTurnFoldReplies(replies, steps, restatedFinals, rewritten);
}

interface TurnSegment {
  readonly startIndex: number;
  readonly key: string;
  readonly startedAt: string;
}

function workEntryAnsweredAt(entry: WorkLogEntry): string {
  const completedAt = entry.projectedItem?.item.completedAt;
  return completedAt ? DateTime.formatIso(completedAt) : entry.createdAt;
}

/**
 * Where a turn's work splits: at each steer, and after each answered question that has earlier
 * work, so the steer or answer sits between the work it split.
 */
export function turnSegments(group: {
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly steerSegments: ReadonlyArray<{
    readonly startIndex: number;
    readonly steer: TimelineEntry;
  }>;
}): TurnSegment[] {
  const steersByStartIndex = new Map(
    group.steerSegments.map(({ startIndex, steer }) => [startIndex, steer]),
  );
  const segments: TurnSegment[] = [];
  for (const [index, entry] of group.entries.entries()) {
    const startIndex = index + 1;
    if (index > 0 && entry.kind === "work" && entry.entry.questionAnswer !== undefined) {
      // Back-to-back questions split once, after the last answer.
      const previous = segments.at(-1);
      if (
        previous?.key.startsWith("answer:") === true &&
        group.entries
          .slice(previous.startIndex, index)
          .every((between) => timelineEntryReplyStep(between).kind !== "other")
      ) {
        segments.pop();
      }
      segments.push({
        startIndex,
        key: `answer:${entry.id}`,
        startedAt: workEntryAnsweredAt(entry.entry),
      });
    }
    const steer = steersByStartIndex.get(startIndex);
    if (steer !== undefined) {
      // A steer right after an answer takes over its split.
      if (segments.at(-1)?.startIndex === startIndex) segments.pop();
      segments.push({ startIndex, key: `steer:${steer.id}`, startedAt: steer.createdAt });
    }
  }
  return segments;
}

function interruptedRunIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<RunId> {
  const runIds = new Set<RunId>();
  for (const entry of entries) {
    if (entry.kind !== "event") continue;
    const { item } = entry.projectedItem;
    if (
      item.runId !== null &&
      (item.type === "run_interrupt_request" || item.type === "run_interrupt_result")
    ) {
      runIds.add(item.runId);
    }
  }
  return runIds;
}

/**
 * Replies that render collapsed because the agent wrote them again: those inside a fold, and
 * those of a run left open while it waits on a question or after a stop.
 */
export function replacedReplyEntryIds(input: {
  readonly rewrittenReplies: RewrittenReplies;
  readonly retainedReplyEntryIds: ReadonlySet<string>;
  readonly folds: Iterable<{ readonly hiddenEntryIds: ReadonlySet<string> }>;
  readonly groupsByRunId:
    | ReadonlyMap<RunId, { readonly entries: ReadonlyArray<TimelineEntry> }>
    | undefined;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly latestRun: TimelineLatestRun | null;
  readonly unsettledRunId: RunId | null;
}): ReadonlySet<string> {
  const { restatedIds } = input.rewrittenReplies;
  const ids = foldedReplacedReplyIds(input.folds, input.rewrittenReplies);
  if (restatedIds.size === 0) return ids;
  const stoppedRunIds = interruptedRunIds(input.timelineEntries);
  for (const [runId, { entries }] of input.groupsByRunId ?? []) {
    // A stopped run stays itemized only until a newer run starts.
    const staysOpen =
      (stoppedRunIds.has(runId) && (input.latestRun === null || input.latestRun.runId === runId)) ||
      (runId === input.unsettledRunId &&
        entries.some(
          (entry) =>
            entry.kind === "work" &&
            entry.entry.itemType === "user_input_request" &&
            entry.entry.questionAnswer === undefined,
        ));
    if (!staysOpen) continue;
    for (const { id } of entries) {
      if (restatedIds.has(id) && !input.retainedReplyEntryIds.has(id)) ids.add(id);
    }
  }
  return ids;
}

export interface ReplacedReply {
  readonly groupId: string;
  readonly expanded: boolean;
}

export function replacedReplyFields(
  entryId: string,
  replacedEntryIds: ReadonlySet<string>,
  expandedWorkGroupIds: ReadonlySet<string> | undefined,
): { readonly replacedReply?: ReplacedReply } {
  if (!replacedEntryIds.has(entryId)) return {};
  const groupId = `replaced-reply:${entryId}`;
  return { replacedReply: { groupId, expanded: expandedWorkGroupIds?.has(groupId) ?? false } };
}

export function sameReplacedReply(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  return (
    a.replacedReply?.expanded === b.replacedReply?.expanded &&
    a.replacedReply?.groupId === b.replacedReply?.groupId
  );
}
