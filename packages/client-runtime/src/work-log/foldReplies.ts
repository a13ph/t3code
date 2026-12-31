import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  type TurnFoldReplyEntry,
} from "../turnFoldReplies.ts";
import {
  questionLeadInIds,
  refusedLeadInRetryIds,
  type ReplyTimelineStep,
} from "./questionLeadIns.ts";
import { makeReplyComparator, replacedReplyIds } from "./replacedReplies.ts";

interface TurnFoldReplies {
  /** Replies, and the questions they led into, that stay in view when the turn folds. */
  readonly retainedIds: ReadonlySet<string>;
  /** Replies the agent wrote again later in the turn. */
  readonly replacedIds: ReadonlySet<string>;
  /**
   * Text before a refused question, and reports sent with send_to_user, that a later reply
   * in view repeats.
   */
  readonly restatedIds: ReadonlySet<string>;
}

/**
 * How each reply of one turn folds. `replies` and `steps` describe the same entries;
 * `restatedFinals` maps the final answers that fold to the later reply that restates each.
 */
export function selectTurnFoldReplies(
  replies: ReadonlyArray<TurnFoldReplyEntry>,
  steps: ReadonlyArray<ReplyTimelineStep>,
  restatedFinals: ReadonlyMap<string, string>,
): TurnFoldReplies {
  const retainedIds = new Set(selectRetainedTurnFoldAssistantIds(replies));
  const restates = makeReplyComparator();
  for (const id of questionLeadInIds(steps, restates)) retainedIds.add(id);
  const replacedIds = replacedReplyIds(steps);

  const terminal = replies[findTerminalTurnFoldAssistantIndex(replies)];
  const terminalId = terminal?.kind === "assistant" ? terminal.id : null;
  const finalAnswerIds = new Set(
    replies.flatMap((reply) =>
      reply.kind === "assistant" && reply.phase === "final_answer" ? [reply.id] : [],
    ),
  );
  const retryIdsByLeadIn = refusedLeadInRetryIds(steps);
  const restatedIds = new Set<string>();
  // From the last reply back, so each is compared only with replies known to stay in view.
  const inView: Array<{ readonly id: string; readonly text: string }> = [];
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (step.kind !== "reply") continue;
    const retryIds = retryIdsByLeadIn.get(step.id);
    const foldsWhenRestated = retryIds !== undefined || step.sent === true;
    const showsUnlessRestated =
      foldsWhenRestated || (finalAnswerIds.has(step.id) && !restatedFinals.has(step.id));
    const restated =
      showsUnlessRestated &&
      inView.some((later) => restates(later.text, step.text, retryIds?.has(later.id) ?? false));
    if (retryIds !== undefined && !restated) retainedIds.add(step.id);
    if (step.sent && restated && inView.some((later) => later.text === step.text)) {
      retainedIds.delete(step.id);
    }
    if (foldsWhenRestated && restated && !retainedIds.has(step.id)) restatedIds.add(step.id);
    if (retainedIds.has(step.id) || step.id === terminalId || (showsUnlessRestated && !restated)) {
      inView.push(step);
    }
  }
  return { retainedIds, replacedIds: new Set([...replacedIds, ...restatedIds]), restatedIds };
}

/** Replies, over all settled turns, that the agent wrote again later in their turn. */
export interface RewrittenReplies {
  readonly replacedIds: Set<string>;
  /** The `restatedIds` of each turn's `TurnFoldReplies`. */
  readonly restatedIds: Set<string>;
}

export function emptyRewrittenReplies(): RewrittenReplies {
  return { replacedIds: new Set(), restatedIds: new Set() };
}

/** Adds one turn's rewritten replies to `rewritten` and returns the ones that stay in view. */
export function collectTurnFoldReplies(
  replies: ReadonlyArray<TurnFoldReplyEntry>,
  steps: ReadonlyArray<ReplyTimelineStep>,
  restatedFinals: ReadonlyMap<string, string>,
  rewritten: RewrittenReplies,
): ReadonlySet<string> {
  const fold = selectTurnFoldReplies(replies, steps, restatedFinals);
  for (const id of fold.replacedIds) rewritten.replacedIds.add(id);
  for (const id of fold.restatedIds) rewritten.restatedIds.add(id);
  for (const id of restatedFinals.keys()) rewritten.replacedIds.add(id);
  return fold.retainedIds;
}

/** The replaced replies inside the folds, open or closed. */
export function foldedReplacedReplyIds(
  folds: Iterable<{ readonly hiddenEntryIds: ReadonlySet<string> }>,
  { replacedIds }: RewrittenReplies,
): Set<string> {
  const ids = new Set<string>();
  if (replacedIds.size === 0) return ids;
  for (const fold of folds) {
    for (const id of fold.hiddenEntryIds) if (replacedIds.has(id)) ids.add(id);
  }
  return ids;
}
