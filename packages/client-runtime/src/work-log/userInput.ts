import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options"> &
  Partial<Pick<OrchestrationV2UserInputQuestion, "header" | "question">>;

/** One question of an answered ask, as the user's reply shows it. */
export interface QuestionAnswerItem {
  readonly questionId: string;
  /** What the agent asked, or its header when the request no longer has the text. */
  readonly question: string | null;
  readonly answer: string;
  readonly attachments: UserInputAttachmentAnswerPayload["attachmentsByQuestionId"][string];
}

/** Markdown quoting every line of `text`, so a question reads apart from the answer under it. */
function quoteMarkdown(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n");
}

/** The question quoted, then the answer, as one markdown text. */
export function questionAnswerMarkdown(item: QuestionAnswerItem): string {
  const quote = item.question?.trim() ? quoteMarkdown(item.question) : "";
  const answer = item.answer.trim();
  return [quote, answer].filter(Boolean).join("\n\n");
}

export function userInputRequestQuestions(
  item: OrchestrationV2TurnItem | undefined,
): ReadonlyArray<AnsweredQuestion> | undefined {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): string {
  if (typeof value === "string") {
    // Options with an explicit value were submitted as that value, not their label.
    const option = question?.options.find((candidate) => candidate.value === value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

export function getQuestionAnswerPreview(
  answer: UserInputAttachmentAnswerPayload,
  questions?: ReadonlyArray<AnsweredQuestion>,
): string {
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      getQuestionAnswerText(
        value,
        questions?.find((question) => question.id === questionId),
      ),
    )
    .filter(Boolean);
  const attachments = Object.values(answer.attachmentsByQuestionId)
    .flat()
    .map((attachment) => attachment.name);
  return (
    answers.length > 0
      ? answers.join(" · ")
      : attachments.length > 0
        ? attachments.join(", ")
        : Object.values(answer.questionTextById ?? {}).join(" · ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The questions the user answered, in the order the agent asked them. Empty when nothing was
 * answered, so a question closed without an answer keeps its plain row.
 */
export function questionAnswerItems(
  answer: UserInputAttachmentAnswerPayload | undefined,
  questions?: ReadonlyArray<AnsweredQuestion>,
): ReadonlyArray<QuestionAnswerItem> {
  if (answer === undefined) return [];
  const questionIds = new Set([
    ...(questions ?? []).map((question) => question.id),
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  return [...questionIds].flatMap((questionId) => {
    const question = questions?.find((candidate) => candidate.id === questionId);
    const text = getQuestionAnswerText(answer.answers[questionId], question);
    const attachments = answer.attachmentsByQuestionId[questionId] ?? [];
    if (text.trim() === "" && attachments.length === 0) return [];
    return [
      {
        questionId,
        question:
          question?.question ?? answer.questionTextById?.[questionId] ?? question?.header ?? null,
        answer: text,
        attachments,
      },
    ];
  });
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some((value) => getQuestionAnswerText(value)) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
