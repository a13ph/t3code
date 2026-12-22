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
import { replacedReplyIds, replyTextRestates } from "./replacedReplies.ts";

export interface TurnFoldReplies {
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

/** How each reply of one turn folds. `replies` and `steps` describe the same entries. */
export function selectTurnFoldReplies(
  replies: ReadonlyArray<TurnFoldReplyEntry>,
  steps: ReadonlyArray<ReplyTimelineStep>,
): TurnFoldReplies {
  const retainedIds = new Set(selectRetainedTurnFoldAssistantIds(replies));
  for (const id of questionLeadInIds(steps)) retainedIds.add(id);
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
    const showsUnlessRestated = foldsWhenRestated || finalAnswerIds.has(step.id);
    const restated =
      showsUnlessRestated &&
      inView.some((later) =>
        replyTextRestates(later.text, step.text, retryIds?.has(later.id) ?? false),
      );
    if (retryIds !== undefined && !restated) retainedIds.add(step.id);
    if (foldsWhenRestated && restated && !retainedIds.has(step.id)) restatedIds.add(step.id);
    if (retainedIds.has(step.id) || step.id === terminalId || (showsUnlessRestated && !restated)) {
      inView.push(step);
    }
  }
  return { retainedIds, replacedIds: new Set([...replacedIds, ...restatedIds]), restatedIds };
}
