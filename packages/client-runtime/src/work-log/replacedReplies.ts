import type { ReplyTimelineStep } from "./questionLeadIns.ts";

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

// One cache per run or folded turn. A later projection sees fresh text.
export function makeReplyComparator() {
  let statements: Map<string, ReadonlySet<string>> | undefined;
  let fullText: Map<string, ReadonlySet<string>> | undefined;
  const pairs = (text: string, includeQuestions: boolean) => {
    const cache = includeQuestions ? (fullText ??= new Map()) : (statements ??= new Map());
    const cached = cache.get(text);
    if (cached !== undefined) return cached;
    const value = wordPairs(includeQuestions ? text : withoutQuestions(text));
    cache.set(text, value);
    return value;
  };
  return (later: string, earlier: string, sameAsk: boolean) =>
    replyTextRestates(later, earlier, sameAsk, pairs);
}

/**
 * Whether `later` replaces `earlier`: it carries 80% of `earlier`'s adjacent word pairs outside
 * questions, or, written for the same ask, 10% of them at half the length or more, as a reworded
 * lead-in after a refused call does.
 */
export function replyTextRestates(
  later: string,
  earlier: string,
  sameAsk: boolean,
  pairs: (text: string, includeQuestions: boolean) => ReadonlySet<string> = (text, include) =>
    wordPairs(include ? text : withoutQuestions(text)),
): boolean {
  let earlierPairs = pairs(earlier, false);
  const includeQuestions = earlierPairs.size === 0;
  if (includeQuestions) earlierPairs = pairs(earlier, true);
  if (earlierPairs.size === 0) return later.trim() === earlier.trim();
  const laterPairs = pairs(later, includeQuestions);
  let shared = 0;
  for (const pair of earlierPairs) if (laterPairs.has(pair)) shared += 1;
  if (shared * 5 >= earlierPairs.size * 4) return true;
  return sameAsk && shared * 10 >= earlierPairs.size && later.length * 2 >= earlier.length;
}

interface FinalAnswerCandidate {
  readonly kind: "reply";
  readonly id: string;
  readonly runId: string | null;
  readonly text: string;
  readonly finalAnswer: boolean;
  /** A report sent with send_to_user, which stays in view when its turn settles. */
  readonly sent: boolean;
  /** Whether the text can stand for an earlier copy: not streaming, not cut off by a stop. */
  readonly completed: boolean;
}

/** One entry of the timeline, reduced to what tells whether a final answer was sent again. */
export type FinalAnswerStep =
  | FinalAnswerCandidate
  /** A Stop hook sent the reply before it back. */
  | { readonly kind: "stop-hook"; readonly runId: string | null }
  /** A user message or an answered question; without a run it counts for every run. */
  | { readonly kind: "user"; readonly runId: string | null };

interface RunReply extends FinalAnswerCandidate {
  /** Earlier replies a Stop hook sent back, with no user message since. */
  readonly sentBackIds: ReadonlySet<string>;
}

function runRepliesById(
  steps: ReadonlyArray<FinalAnswerStep>,
): ReadonlyMap<string, ReadonlyArray<RunReply>> {
  const runs = new Map<string, { replies: RunReply[]; sentBackIds: ReadonlySet<string> }>();
  for (const step of steps) {
    if (step.kind === "user" && step.runId === null) {
      for (const run of runs.values()) run.sentBackIds = new Set();
    }
    if (step.runId === null) continue;
    let run = runs.get(step.runId);
    if (run === undefined) {
      run = { replies: [], sentBackIds: new Set() };
      runs.set(step.runId, run);
    }
    if (step.kind === "reply") {
      run.replies.push({ ...step, sentBackIds: run.sentBackIds });
    } else if (step.kind === "user") {
      run.sentBackIds = new Set();
    } else {
      const sentBack = run.replies.at(-1);
      if (sentBack !== undefined) run.sentBackIds = new Set([...run.sentBackIds, sentBack.id]);
    }
  }
  return new Map([...runs].map(([runId, { replies }]) => [runId, replies]));
}

/**
 * Final answers that a later reply of the same run restates, each mapped to that reply, as when a
 * Stop hook has Claude send its final reply again with fixes; that copy may be reworded. Only a
 * whole copy that stays in view once the turn settles counts: a final answer, a sent report, or
 * the run's last reply, and none that a later copy replaces in turn.
 */
export function restatedFinalAnswers(
  steps: ReadonlyArray<FinalAnswerStep>,
): ReadonlyMap<string, string> {
  const restated = new Map<string, string>();
  for (const runReplies of runRepliesById(steps).values()) {
    const firstFinalIndex = runReplies.findIndex((reply) => reply.finalAnswer);
    if (firstFinalIndex < 0) continue;
    if (runReplies.length < 2) continue;
    const restates = makeReplyComparator();
    const inView: RunReply[] = [];
    for (let index = runReplies.length - 1; index >= firstFinalIndex; index -= 1) {
      const reply = runReplies[index]!;
      const isLast = index === runReplies.length - 1;
      if (!reply.finalAnswer && !reply.sent && !isLast) continue;
      const copy = inView.find((later) =>
        // A sent report also folds as a refused question's lead-in, under the looser rule.
        restates(later.text, reply.text, reply.sent || later.sentBackIds.has(reply.id)),
      );
      if (copy === undefined) {
        if (reply.completed) inView.push(reply);
      } else if (reply.finalAnswer) {
        restated.set(reply.id, copy.id);
      }
    }
  }
  return restated;
}

/**
 * Takes a restated final answer out of `hiddenIds` unless the reply that restates it is one of
 * `entries` and stays in view. Pass the entries that fold together.
 */
export function showUncopiedAnswers(
  hiddenIds: Set<string>,
  entries: ReadonlyArray<{ readonly id: string }>,
  restatedFinals: ReadonlyMap<string, string>,
): void {
  if (restatedFinals.size === 0) return;
  const shownIds = new Set(entries.flatMap(({ id }) => (hiddenIds.has(id) ? [] : [id])));
  for (const [id, copyId] of restatedFinals) if (!shownIds.has(copyId)) hiddenIds.delete(id);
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
