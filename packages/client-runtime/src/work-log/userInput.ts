import {
  type OrchestrationV2TurnItem,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { questionAnswerEntries, quoteQuestion } from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

import { escapeLoneListMarker } from "../userMessage.ts";

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function noneSelectedLabel(resolve: M = mSource) {
  return resolve(msg("None selected"));
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
) {
  const entries = questionAnswerEntries(answer, questions).map(({ noneSelected, ...entry }) => ({
    ...entry,
    text: noneSelected ? noneSelectedLabel(resolve) : entry.text,
  }));
  const preview =
    entries
      .map((entry) => entry.text)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export type QuestionAnswerItem = ReturnType<typeof getQuestionAnswerHistory>["entries"][number];

/**
 * The questions the user answered. Empty when nothing was answered, so a question closed
 * without an answer keeps its plain row.
 */
export function questionAnswerItems(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
): ReadonlyArray<QuestionAnswerItem> {
  return getQuestionAnswerHistory(answer, questions, resolve).entries.filter(
    (entry) => entry.text.trim() !== "" || entry.attachments.length > 0,
  );
}

/** The question quoted, then the answer, as one markdown text. */
export function questionAnswerMarkdown(
  item: Pick<QuestionAnswerItem, "question" | "text">,
): string {
  const quote = item.question?.trim() ? quoteQuestion(item.question) : "";
  return [quote, escapeLoneListMarker(item.text.trim())].filter(Boolean).join("\n\n");
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
