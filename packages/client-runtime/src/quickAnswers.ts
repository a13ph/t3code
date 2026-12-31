import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  type AssistantCitation,
  type QuickAnswerActions,
} from "@t3tools/contracts";
import {
  collectAssistantCitations,
  formatAssistantCitationHref,
  quickAnswerFromComment,
  serializeAssistantCitation,
  withAssistantCitationComment,
  withDraftAnswer,
  withoutCitationAnswerRoutes,
  type QuickAnswer,
} from "@t3tools/shared/assistantCitations";
import { msg, type Msg } from "gt-i18n";

export const QUICK_ANSWER_LABELS: Readonly<Record<QuickAnswer, string | Msg>> = {
  yes: msg({ context: "quick answer to one item of a reply" })`Yes`,
  no: msg({ context: "quick answer to one item of a reply" })`No`,
  explain: msg({ context: "quick answer to one item of a reply" })`Explain`,
  later: msg({ context: "quick answer to one item of a reply" })`Later`,
};

/** An action's name: its own words once they are not the default ones. */
export function quickAnswerLabel(
  answer: QuickAnswer,
  actions: QuickAnswerActions,
  resolve: (message: string | Msg) => string,
): string {
  const { comment } = actions[answer];
  return comment === DEFAULT_HIGHLIGHTER_SETTINGS.actions[answer].comment
    ? resolve(QUICK_ANSWER_LABELS[answer])
    : comment;
}

const SECTION_NUMBER = /^\s*(?:\p{Extended_Pictographic}\uFE0F?\s*)?(\d+(?:\.\d+)*[.)]?)(?=\s|$)/u;

/** Where the number that opens a section sits in `text`, as in `2. Label` or `2.1 Label`. */
export function findSectionNumber(text: string): { start: number; end: number } | null {
  const match = SECTION_NUMBER.exec(text);
  return match ? { start: match[0].length - match[1]!.length, end: match[0].length } : null;
}

function citationIdentity(citation: AssistantCitation): string {
  return formatAssistantCitationHref(
    withoutCitationAnswerRoutes(withAssistantCitationComment(citation, "")),
  );
}

/** The last citation of the same passage in `text`, whatever its comment. */
export function findCitationOf(text: string, citation: AssistantCitation) {
  if (!text.includes("t3-citation:")) return null;
  const identity = citationIdentity(citation);
  return (
    collectAssistantCitations(text).findLast(
      (match) => citationIdentity(match.citation) === identity,
    ) ?? null
  );
}

/**
 * The change to `prompt` that gives an already cited passage `answer`, or null when the answer
 * needs a citation of its own. The answer the citation already holds takes the citation out, and
 * a comment the user wrote is never overwritten.
 */
export function quickAnswerEdit(
  prompt: string,
  citation: AssistantCitation,
  answer: QuickAnswer,
  actions: QuickAnswerActions = DEFAULT_HIGHLIGHTER_SETTINGS.actions,
): { start: number; end: number; text: string } | null {
  const identity = citationIdentity(citation);
  const match = collectAssistantCitations(prompt).find(
    ({ citation: cited }) =>
      citationIdentity(cited) === identity &&
      (!cited.comment?.trim() || quickAnswerFromComment(cited.comment, actions) !== null),
  );
  if (!match) return null;
  if (quickAnswerFromComment(match.citation.comment, actions) === answer) {
    return { start: match.start, end: match.end + (prompt[match.end] === " " ? 1 : 0), text: "" };
  }
  return {
    start: match.start,
    end: match.end,
    text: serializeAssistantCitation(
      withDraftAnswer(match.citation, actions[answer].comment, actions),
    ),
  };
}

/** Only the citations of a draft, so typing around them leaves the value unchanged. */
export function draftCitationSources(draft: string): string {
  return draft.includes("t3-citation:")
    ? collectAssistantCitations(draft)
        .map(({ source }) => source)
        .join(" ")
    : "";
}
