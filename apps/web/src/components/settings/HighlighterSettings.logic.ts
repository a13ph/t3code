import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  QUICK_ANSWERS,
  type QuickAnswer,
  type QuickAnswerActions,
} from "@t3tools/contracts";
import { normalizeQuickAnswerWord } from "@t3tools/shared/assistantCitations";

const wordsOf = (actions: QuickAnswerActions, answer: QuickAnswer) =>
  [actions[answer].comment, ...actions[answer].synonyms].map(normalizeQuickAnswerWord);

/** Another action that already has `word`: one comment cannot mean two answers. */
export function quickAnswerWordOwner(
  actions: QuickAnswerActions,
  answer: QuickAnswer,
  word: string,
): QuickAnswer | null {
  const normalized = normalizeQuickAnswerWord(word);
  return (
    QUICK_ANSWERS.find(
      (other) => other !== answer && wordsOf(actions, other).includes(normalized),
    ) ?? null
  );
}

export interface QuickAnswerWordsEdit {
  readonly actions: QuickAnswerActions;
  /** The words left out because another action has them. */
  readonly taken: ReadonlyArray<{ readonly word: string; readonly owner: QuickAnswer }>;
}

/** Reads a comma-separated list. */
export function withQuickAnswerSynonyms(
  actions: QuickAnswerActions,
  answer: QuickAnswer,
  list: string,
): QuickAnswerWordsEdit {
  const seen = new Set([normalizeQuickAnswerWord(actions[answer].comment)]);
  const synonyms: string[] = [];
  const taken: { word: string; owner: QuickAnswer }[] = [];
  for (const word of list.split(",").map((part) => part.trim())) {
    const normalized = normalizeQuickAnswerWord(word);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    const owner = quickAnswerWordOwner(actions, answer, word);
    if (owner) taken.push({ word, owner });
    else synonyms.push(word);
  }
  return { actions: { ...actions, [answer]: { ...actions[answer], synonyms } }, taken };
}

/** The text replaced stays as a synonym, so comments already sent with it keep their colour. */
export function withQuickAnswerComment(
  actions: QuickAnswerActions,
  answer: QuickAnswer,
  text: string,
): QuickAnswerWordsEdit {
  // It can become a synonym, and a comma separates those.
  const words = text.replaceAll(",", " ").trim().replace(/\s+/g, " ");
  const comment = words || DEFAULT_HIGHLIGHTER_SETTINGS.actions[answer].comment;
  const owner = quickAnswerWordOwner(actions, answer, comment);
  if (owner) return { actions, taken: [{ word: comment, owner }] };
  const action = actions[answer];
  const normalized = normalizeQuickAnswerWord(comment);
  const synonyms = [action.comment, ...action.synonyms].filter(
    (word, index, all) =>
      normalizeQuickAnswerWord(word) !== normalized && all.indexOf(word) === index,
  );
  return { actions: { ...actions, [answer]: { ...action, comment, synonyms } }, taken: [] };
}

/** Takes the default words back from the synonyms of other actions, unless one writes them. */
export function withDefaultQuickAnswer(
  actions: QuickAnswerActions,
  answer: QuickAnswer,
): QuickAnswerWordsEdit {
  const words = wordsOf(DEFAULT_HIGHLIGHTER_SETTINGS.actions, answer);
  const isDefault = (word: string) => words.includes(normalizeQuickAnswerWord(word));
  const next = { ...actions, [answer]: DEFAULT_HIGHLIGHTER_SETTINGS.actions[answer] };
  const taken: { word: string; owner: QuickAnswer }[] = [];
  for (const owner of QUICK_ANSWERS) {
    if (owner === answer) continue;
    const { comment, synonyms } = actions[owner];
    if (isDefault(comment)) taken.push({ word: comment, owner });
    next[owner] = { ...actions[owner], synonyms: synonyms.filter((word) => !isDefault(word)) };
  }
  return taken.length > 0 ? { actions, taken } : { actions: next, taken };
}
