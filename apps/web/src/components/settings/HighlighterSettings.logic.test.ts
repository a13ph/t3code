import { DEFAULT_HIGHLIGHTER_SETTINGS } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  withDefaultQuickAnswer,
  withQuickAnswerComment,
  withQuickAnswerSynonyms,
} from "./HighlighterSettings.logic";

const { actions } = DEFAULT_HIGHLIGHTER_SETTINGS;

it("reads synonyms from a list and leaves out the words of other actions", () => {
  const edit = withQuickAnswerSynonyms(actions, "yes", " ok, Sure ,, sure, +, LATER, ? ");

  expect(edit.actions).toEqual({ ...actions, yes: { ...actions.yes, synonyms: ["ok", "Sure"] } });
  expect(edit.taken).toEqual([
    { word: "LATER", owner: "later" },
    { word: "?", owner: "explain" },
  ]);
});

it("keeps a replaced comment as a synonym that the list reads back", () => {
  const listed = withQuickAnswerSynonyms(actions, "yes", "yes, do it").actions;
  const first = withQuickAnswerComment(listed, "yes", " yes,  do it, ").actions;
  expect([first.yes.comment, first.yes.synonyms]).toEqual(["yes do it", ["+", "yes", "do it"]]);

  const second = withQuickAnswerComment(first, "yes", "DO it").actions;
  const { synonyms } = second.yes;
  expect([second.yes.comment, synonyms]).toEqual(["DO it", ["yes do it", "+", "yes"]]);

  const edited = withQuickAnswerSynonyms(second, "yes", `${synonyms.join(", ")}, fine`).actions;
  expect(edited.yes.synonyms).toEqual([...synonyms, "fine"]);

  expect(withQuickAnswerComment(actions, "yes", " , ").actions).toEqual(actions);
});

it("refuses a comment another action has and restores the default for an empty one", () => {
  expect(withQuickAnswerComment(actions, "no", " Ok ")).toEqual({
    actions,
    taken: [{ word: "Ok", owner: "yes" }],
  });
  const changed = withQuickAnswerComment(actions, "no", "nope").actions;
  expect(withQuickAnswerComment(changed, "no", " ").actions.no.comment).toBe("-");
});

it("gives a reset action its default words back, but not one another action writes", () => {
  const renamed = withQuickAnswerComment(actions, "yes", "sure").actions;
  const freed = withQuickAnswerSynonyms(renamed, "yes", "").actions;

  const lent = withQuickAnswerSynonyms(freed, "later", "ok, wait").actions;
  expect(withDefaultQuickAnswer(lent, "yes")).toEqual({
    actions: { ...actions, later: { ...actions.later, synonyms: ["wait"] } },
    taken: [],
  });

  const swapped = withQuickAnswerComment(freed, "later", "+").actions;
  expect(withDefaultQuickAnswer(swapped, "yes")).toEqual({
    actions: swapped,
    taken: [{ word: "+", owner: "later" }],
  });
});
