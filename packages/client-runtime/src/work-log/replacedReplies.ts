import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

import {
  type WorkLogPresentationEntry,
  workEntryDisplayIndicatesToolFailure,
} from "@t3tools/client-runtime/work-log/presentation";

export type ReplyTimelineStep =
  | { readonly kind: "reply"; readonly id: string; readonly text: string }
  | { readonly kind: "reasoning" }
  | { readonly kind: "refused-question" }
  | { readonly kind: "other" };

export function workEntryReplyStep(
  entry: WorkLogPresentationEntry,
  item: OrchestrationV2TurnItem | undefined,
): ReplyTimelineStep {
  if (entry.itemType === "reasoning") return { kind: "reasoning" };
  if (
    item?.type === "dynamic_tool" &&
    item.toolName === "AskUserQuestion" &&
    workEntryDisplayIndicatesToolFailure(entry)
  ) {
    return { kind: "refused-question" };
  }
  return { kind: "other" };
}

export function firstLine(text: string): string | null {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

function wordPairs(text: string): ReadonlySet<string> {
  const words = text
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
  return new Set(words.slice(1).map((word, index) => `${words[index]} ${word}`));
}

/** The text without its sentences that end in "?", so a repeated question is no resend. */
function withoutQuestions(text: string): string {
  return text
    .split(/(?<=[.!?])\s+|\n/)
    .filter((part) => !part.trim().endsWith("?"))
    .join(" ");
}

/**
 * Whether `later` replaces `earlier`: it carries 80% of `earlier`'s adjacent
 * word pairs outside questions, or, written for the same ask, 10% of them at
 * half the length or more, as a reworded lead-in after a refused call does.
 */
export function replyTextRestates(later: string, earlier: string, sameAsk = false): boolean {
  let earlierPairs = wordPairs(withoutQuestions(earlier));
  let laterPairs = wordPairs(withoutQuestions(later));
  if (earlierPairs.size === 0) {
    earlierPairs = wordPairs(earlier);
    laterPairs = wordPairs(later);
  }
  if (earlierPairs.size === 0) return later.trim() === earlier.trim();
  let shared = 0;
  for (const pair of earlierPairs) if (laterPairs.has(pair)) shared += 1;
  if (shared * 5 >= earlierPairs.size * 4) return true;
  return sameAsk && shared * 10 >= earlierPairs.size && later.length * 2 >= earlier.length;
}

export interface FinalAnswerCandidate {
  readonly id: string;
  readonly runId: string | null;
  readonly text: string;
  readonly finalAnswer: boolean;
  /** A report sent with send_to_user, which stays in view when its turn settles. */
  readonly sent: boolean;
}

/**
 * Final answers that a later reply of the same run restates, as when a Stop
 * hook has Claude send its final reply again with fixes. Only a copy that
 * stays in view once the turn settles counts: a final answer, a sent report,
 * or the run's last reply.
 */
export function restatedFinalAnswerIds(
  replies: ReadonlyArray<FinalAnswerCandidate>,
): ReadonlySet<string> {
  const repliesByRunId = new Map<string, FinalAnswerCandidate[]>();
  for (const reply of replies) {
    if (reply.runId === null) continue;
    const runReplies = repliesByRunId.get(reply.runId);
    if (runReplies === undefined) repliesByRunId.set(reply.runId, [reply]);
    else runReplies.push(reply);
  }
  const restated = new Set<string>();
  for (const runReplies of repliesByRunId.values()) {
    for (const [index, reply] of runReplies.entries()) {
      if (!reply.finalAnswer) continue;
      for (let laterIndex = index + 1; laterIndex < runReplies.length; laterIndex += 1) {
        const later = runReplies[laterIndex]!;
        const inView = later.finalAnswer || later.sent || laterIndex === runReplies.length - 1;
        if (inView && replyTextRestates(later.text, reply.text)) {
          restated.add(reply.id);
          break;
        }
      }
    }
  }
  return restated;
}

/**
 * Replies of one settled turn that the agent wrote again: the lead-in of a
 * refused question, or a reply a Stop hook made it resend with the same first
 * line. The turn's last reply is never replaced.
 */
export function replacedReplyIds(steps: ReadonlyArray<ReplyTimelineStep>): ReadonlySet<string> {
  const replaced = new Set<string>();
  const lastReplyIndex = steps.findLastIndex((step) => step.kind === "reply");
  const laterFirstLines = new Set<string>();
  let nextNonReasoning: ReplyTimelineStep | undefined;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (step.kind === "reply") {
      const line = firstLine(step.text);
      if (
        index !== lastReplyIndex &&
        (nextNonReasoning?.kind === "refused-question" ||
          (line !== null && laterFirstLines.has(line)))
      ) {
        replaced.add(step.id);
      }
      if (line !== null) laterFirstLines.add(line);
    }
    if (step.kind !== "reasoning") nextNonReasoning = step;
  }
  return replaced;
}
