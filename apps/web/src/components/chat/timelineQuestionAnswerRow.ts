import * as Equal from "effect/Equal";
import {
  questionAnswerItems,
  userInputRequestQuestions,
  type QuestionAnswerItem,
} from "@t3tools/client-runtime/work-log/user-input";

import type { MessageResolver } from "../../i18n/messages";
import type { TimelineEntry, WorkLogEntry } from "../../session-logic";

/** An answered question, drawn as the user's own reply so it reads as a turn boundary. */
export interface QuestionAnswerTimelineRow {
  kind: "question-answer";
  id: string;
  createdAt: string;
  entry: WorkLogEntry;
  answers: ReadonlyArray<QuestionAnswerItem>;
}

/**
 * Messages that carry an answer sent after its run ended, which starts a later run. That
 * message is the reply then, and the question keeps its row.
 */
export function answerMessageIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  return new Set<string>(
    entries.flatMap((entry) =>
      entry.kind === "message" && entry.message.id.startsWith("async-answer:")
        ? [entry.message.id]
        : [],
    ),
  );
}

export function questionAnswerRow(
  { id, createdAt, entry }: Extract<TimelineEntry, { kind: "work" }>,
  sentAnswerMessageIds: ReadonlySet<string>,
  resolve: MessageResolver,
): QuestionAnswerTimelineRow | null {
  const { questionAnswer } = entry;
  if (
    questionAnswer === undefined ||
    sentAnswerMessageIds.has(`async-answer:${questionAnswer.requestId}`)
  ) {
    return null;
  }
  const answers = questionAnswerItems(
    questionAnswer,
    userInputRequestQuestions(entry.structuredPayload),
    resolve,
  );
  return answers.length > 0 ? { kind: "question-answer", id, createdAt, entry, answers } : null;
}

export function sameQuestionAnswerRow(
  a: QuestionAnswerTimelineRow,
  b: QuestionAnswerTimelineRow,
): boolean {
  return (
    a.createdAt === b.createdAt &&
    Equal.equals(a.entry, b.entry) &&
    // A language change rewrites the label of an empty choice.
    a.answers.every((answer, index) => answer.text === b.answers[index]?.text)
  );
}
