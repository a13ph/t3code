import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { isQuestionToolName } from "@t3tools/shared/turnFoldReplies";

import {
  type WorkLogPresentationEntry,
  workEntryDisplayIndicatesToolFailure,
} from "./presentation.ts";
import { makeReplyComparator } from "./replacedReplies.ts";

/** One entry of a turn, reduced to what ties the agent's text to the questions it asks. */
export type ReplyTimelineStep =
  | {
      readonly kind: "reply";
      readonly id: string;
      readonly text: string;
      /** Sent with send_to_user, so it stays outside the fold unless it was sent again. */
      readonly sent?: true;
    }
  | { readonly kind: "reasoning" }
  | { readonly kind: "question-call" }
  | { readonly kind: "refused-question" }
  | { readonly kind: "question-request"; readonly id: string }
  | { readonly kind: "other" };

export function workEntryReplyStep(
  entry: WorkLogPresentationEntry,
  item: OrchestrationV2TurnItem | undefined,
  id: string,
): ReplyTimelineStep {
  if (entry.itemType === "reasoning") return { kind: "reasoning" };
  if (entry.itemType === "user_input_request") return { kind: "question-request", id };
  if (item?.type === "dynamic_tool" && isQuestionToolName(item.toolName)) {
    return {
      kind: workEntryDisplayIndicatesToolFailure(entry) ? "refused-question" : "question-call",
    };
  }
  return { kind: "other" };
}

type ReplyStep = Extract<ReplyTimelineStep, { readonly kind: "reply" }>;

/** Earlier lead-ins that no text in `leadIn` restates, followed by `leadIn`. */
function withLeadIn(
  earlier: ReadonlyArray<ReplyStep>,
  leadIn: ReadonlyArray<ReplyStep>,
  sameAskIds: ReadonlySet<string>,
  restates: ReturnType<typeof makeReplyComparator>,
): ReadonlyArray<ReplyStep> {
  return [
    ...earlier.filter(
      (reply) =>
        !leadIn.some((later) => restates(later.text, reply.text, sameAskIds.has(later.id))),
    ),
    ...leadIn,
  ];
}

/**
 * The text an agent wrote right before asking the user a question, and the question itself, stay
 * readable after the turn folds. Reasoning and the question's own tool call between the two keep
 * the pair; any other work breaks it. A refused call's lead-in carries to the next question
 * unless new text written in between restates it.
 */
export function questionLeadInIds(
  steps: ReadonlyArray<ReplyTimelineStep>,
  restates = makeReplyComparator(),
): ReadonlySet<string> {
  const kept = new Set<string>();
  let leadIn: ReplyStep[] = [];
  let refusedLeadIn: ReadonlyArray<ReplyStep> = [];
  let inQuestion = false;
  // Text written right after a refusal, before any other work, is for the same ask.
  let sameAsk = false;
  const sameAskIds = new Set<string>();
  for (const step of steps) {
    if (step.kind === "reasoning") continue;
    if (step.kind === "reply") {
      if (inQuestion) leadIn = [];
      inQuestion = false;
      if (sameAsk) sameAskIds.add(step.id);
      leadIn.push(step);
      continue;
    }
    if (step.kind === "refused-question") {
      refusedLeadIn = withLeadIn(refusedLeadIn, leadIn, sameAskIds, restates);
      leadIn = [];
      inQuestion = false;
      sameAsk = true;
      continue;
    }
    sameAsk = false;
    if (step.kind === "other") {
      leadIn = [];
      inQuestion = false;
      continue;
    }
    // The call itself folds; its lead-in stays even if no request follows.
    const context = withLeadIn(refusedLeadIn, leadIn, sameAskIds, restates);
    inQuestion = inQuestion || context.length > 0;
    for (const reply of context) kept.add(reply.id);
    leadIn = [];
    refusedLeadIn = [];
    if (step.kind === "question-request" && inQuestion) kept.add(step.id);
  }
  return kept;
}

/**
 * Lead-ins of refused question calls, each mapped to the replies written for the same ask: those
 * that lead into another question call with only reasoning and refused calls since the refusal.
 */
export function refusedLeadInRetryIds(
  steps: ReadonlyArray<ReplyTimelineStep>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const retryIds = new Map<string, ReadonlySet<string>>();
  let leadIn: string[] = [];
  for (const [index, step] of steps.entries()) {
    if (step.kind === "reasoning") continue;
    if (step.kind === "reply") {
      leadIn.push(step.id);
      continue;
    }
    if (step.kind === "refused-question") {
      const retries = new Set<string>();
      let written: string[] = [];
      for (const next of steps.slice(index + 1)) {
        if (next.kind === "reasoning") continue;
        if (next.kind === "reply") {
          written.push(next.id);
          continue;
        }
        if (next.kind === "other") break;
        for (const id of written) retries.add(id);
        written = [];
        if (next.kind !== "refused-question") break;
      }
      for (const id of leadIn) retryIds.set(id, retries);
    }
    leadIn = [];
  }
  return retryIds;
}
