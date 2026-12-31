import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  EnvironmentId,
  MessageId,
  ThreadId,
  type AssistantCitation,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { expect, it } from "vite-plus/test";

import {
  findCitationOf,
  findSectionNumber,
  quickAnswerEdit,
  quickAnswerLabel,
} from "./quickAnswers.ts";

const item: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  text: "Red and green.",
  start: 0,
  end: 14,
  prefix: "",
  suffix: "",
};
const cite = (comment?: string, citation = item) =>
  serializeAssistantCitation(comment === undefined ? citation : { ...citation, comment });
const answered = (prompt: string, answer: "yes" | "no" | "explain" | "later") => {
  const edit = quickAnswerEdit(prompt, item, answer);
  return edit && prompt.slice(0, edit.start) + edit.text + prompt.slice(edit.end);
};

it("changes a quick answer, takes it back, and leaves written comments alone", () => {
  const other = cite("+", { ...item, text: "Red and green?" });
  expect(answered(`${other} ${cite("+")} and more`, "no")).toBe(
    `${other} ${cite("-", { ...item, answerMeaning: "no" })} and more`,
  );
  expect(answered(`before ${cite("later")} after`, "later")).toBe("before after");
  expect(answered(cite(), "explain")).toBe(cite("explain", { ...item, answerMeaning: "explain" }));
  expect(answered(`${cite("why this one?")} `, "yes")).toBeNull();
  expect(answered("no citation", "yes")).toBeNull();
  for (const written of ["+ but only on web", "- not yet", "? how"]) {
    expect(answered(cite(written), "no")).toBeNull();
  }
});

it("writes and recognises the words the settings give an answer", () => {
  const { actions: defaults } = DEFAULT_HIGHLIGHTER_SETTINGS;
  const actions = {
    ...defaults,
    yes: { ...defaults.yes, comment: "sure", synonyms: ["fine"] },
  };
  const edit = (comment: string, answer: "yes" | "no") =>
    quickAnswerEdit(cite(comment), item, answer, actions)?.text;

  expect(edit("-", "yes")).toBe(cite("sure", { ...item, answerMeaning: "yes" }));
  expect(edit("Fine", "no")).toBe(cite("-", { ...item, answerMeaning: "no" }));
  expect(edit("fine", "yes")).toBe("");
  // No longer a word of any answer, so it is the user's own comment.
  expect(edit("ok", "no")).toBeUndefined();
  const label = (answer: "yes" | "no") => quickAnswerLabel(answer, actions, () => "default");
  expect([label("yes"), label("no")]).toEqual(["sure", "default"]);
});

it("finds the last citation of the same passage, whatever its comment", () => {
  const text = `${cite("+")} and ${cite("why?")} and ${cite("-", { ...item, start: 5 })}`;
  expect(findCitationOf(text, { ...item, comment: "other" })?.citation.comment).toBe("why?");
  expect(findCitationOf(text, { ...item, start: 9 })).toBeNull();
  const chosen = { ...item, answerRoutes: { thread: false } };
  expect(findCitationOf(cite("+", chosen), item)?.citation.comment).toBe("+");
  expect(quickAnswerEdit(cite("+", chosen), item, "no")?.text).toBe(
    cite("-", { ...chosen, answerMeaning: "no" }),
  );
});

it("finds the number a section opens with", () => {
  const number = (text: string) => {
    const found = findSectionNumber(text);
    return found && text.slice(found.start, found.end);
  };
  expect(["2. Label", "\u2B50 2.1 Label", "12) Label", "31.4"].map(number)).toEqual([
    "2.",
    "2.1",
    "12)",
    "31.4",
  ]);
  expect(["2nd label", "Label 2", "3x faster", "v2.1 notes"].map(number)).toEqual([
    null,
    null,
    null,
    null,
  ]);
});
