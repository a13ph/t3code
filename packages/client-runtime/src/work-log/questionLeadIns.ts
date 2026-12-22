import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { isQuestionToolName } from "@t3tools/shared/turnFoldReplies";

import {
  type WorkLogPresentationEntry,
  workEntryDisplayIndicatesToolFailure,
} from "./presentation.ts";

/** One entry of a turn, reduced to what ties the agent's text to the questions it asks. */
export type ReplyTimelineStep =
  | { readonly kind: "reply"; readonly id: string; readonly text: string }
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

/**
 * The text an agent wrote right before asking the user a question, and the question itself, stay
 * readable after the turn folds. Reasoning and the question's own tool call between the two keep
 * the pair; any other work breaks it. A refused call's lead-in carries to the next question when
 * the agent writes no new text in between.
 */
export function questionLeadInIds(steps: ReadonlyArray<ReplyTimelineStep>): ReadonlySet<string> {
  const kept = new Set<string>();
  let leadIn: string[] = [];
  let refusedLeadIn: string[] = [];
  let inQuestion = false;
  for (const step of steps) {
    if (step.kind === "reasoning") continue;
    if (step.kind === "reply") {
      if (inQuestion) leadIn = [];
      inQuestion = false;
      refusedLeadIn = [];
      leadIn.push(step.id);
      continue;
    }
    if (step.kind === "other" || step.kind === "refused-question") {
      if (step.kind === "refused-question" && leadIn.length > 0) refusedLeadIn = leadIn;
      leadIn = [];
      inQuestion = false;
      continue;
    }
    // The call itself folds; its lead-in stays even if no request follows.
    const context = leadIn.length > 0 ? leadIn : refusedLeadIn;
    inQuestion = inQuestion || context.length > 0;
    for (const id of context) kept.add(id);
    leadIn = [];
    refusedLeadIn = [];
    if (step.kind === "question-request" && inQuestion) kept.add(step.id);
  }
  return kept;
}
