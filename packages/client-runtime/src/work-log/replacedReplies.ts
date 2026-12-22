import type { ReplyTimelineStep } from "./questionLeadIns.ts";

export function firstLine(text: string): string | null {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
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
