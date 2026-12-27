import { expect, it } from "vite-plus/test";
import {
  collectCitedAssistantSpans,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { citationsOfView, collectMobileAssistantTextSelectors } from "./assistantCitationSelection";
import {
  citedSpanHighlights,
  findShownCitation,
  findTappedCodeBlock,
  findTappedQuickAnswerItem,
} from "./quickAnswerItems";

const markdown = [
  "# 2. Fruit",
  "",
  "**2.1 Apples.** Red or green.",
  "",
  "3. Pears `ripen`",
  "   slowly.",
  "   - Same line.",
  "4. Plums do not.",
  "   - Same line.",
  "",
  "12 of them are plain prose.",
  "",
  "## Ripe fruit",
  "",
  "```sh",
  "pick --ripe",
  "",
  "eat",
  "```",
].join("\n");
const shown = [
  "2. Fruit",
  "2.1 Apples. Red or green.",
  "Pears ripen slowly.",
  "Same line.",
  "Plums do not.",
  "Same line.",
  "12 of them are plain prose.",
  "Ripe fruit",
].join("\n");
const tapAt = (index: number) =>
  findTappedQuickAnswerItem({
    markdown,
    segment: markdown,
    path: "0:0",
    tap: { text: shown, index },
  });

it("cites a tapped number or bullet as selecting its item does", () => {
  for (const [text, label] of [
    ["2. Fruit", "2."],
    ["2.1 Apples. Red or green.", "2.1"],
    ["Pears ripen slowly.", "3."],
    ["Plums do not.", "4."],
    ["12 of them are plain prose.", "\u00b6"],
    ["Ripe fruit", "\u00b6"],
  ] as const) {
    const [selected] = collectMobileAssistantTextSelectors(markdown, "0:0", text);
    expect(tapAt(shown.indexOf(text))).toEqual({ selector: selected!.selector, label });
  }
  const repeated = collectMobileAssistantTextSelectors(markdown, "0:0", "Same line.");
  expect(tapAt(shown.indexOf("Same line."))?.selector).toEqual(repeated[0]!.selector);
  expect(tapAt(shown.lastIndexOf("Same line."))?.selector).toEqual(repeated[1]!.selector);

  expect(tapAt(shown.indexOf("slowly"))).toBeNull();
  expect(tapAt(shown.indexOf("Fruit"))).toBeNull();
  expect(tapAt(shown.indexOf("of them"))).toBeNull();
});

it("cites a tapped code block as selecting all of its code does", () => {
  const tapCode = (code: string) =>
    findTappedCodeBlock({ markdown, segment: markdown, path: "0:0", code });
  const [selected] = collectMobileAssistantTextSelectors(markdown, "0:0", "pick --ripe\n\neat");
  expect(tapCode("pick --ripe\n\neat\n")).toEqual({
    selector: selected!.selector,
    label: "\u00b6",
  });
  expect(tapCode("Ripe fruit")).toBeNull();
});

it("finds a cited passage in text whose whitespace differs", () => {
  const { selector } = tapAt(shown.indexOf("Pears"))!;
  const spaced = shown.replaceAll("\n", "\n\n");
  const range = findShownCitation(spaced, selector)!;
  expect(spaced.slice(range.start, range.end)).toBe("Pears ripen slowly.");
});

const cite = (reply: string, path: string, text: string, comment?: string) => {
  const [selected] = collectMobileAssistantTextSelectors(reply, path, text);
  return serializeAssistantCitation({
    version: 1,
    environmentId: "environment" as never,
    threadId: "thread" as never,
    messageId: "message" as never,
    ...selected!.selector,
    ...(comment === undefined ? {} : { comment }),
  });
};
const spansOf = (...citations: string[]) => collectCitedAssistantSpans(citations).get("message")!;
const colors = {
  plain: "plain",
  plainBlock: "plain block",
  yes: "yes",
  no: "no",
  explain: "explain",
  later: "later",
};
const painted = (text: string, spans: ReturnType<typeof spansOf>, tableAt = text.length) => {
  const blocks = [
    { start: 0, end: tableAt, kind: "text" as const },
    { start: tableAt, end: text.length, kind: "table" as const },
  ];
  return citedSpanHighlights({ text, blocks }, spans, colors).map(({ start, end, color }) => [
    text.slice(start, end),
    color,
  ]);
};

it("paints every cited passage, with its answer's color or the plain one", () => {
  const spans = spansOf(
    cite(markdown, "0:0", "Pears ripen slowly.", "+"),
    cite(markdown, "0:0", "2. Fruit", "ok"),
    cite(markdown, "0:0", "Plums do not.", "why these"),
    cite(markdown, "0:0", "12 of them are plain prose.\nRipe fruit"),
  );
  expect(painted(shown, spans)).toEqual([
    ["Plums do not.", "plain"],
    ["12 of them are plain prose.\nRipe fruit", "plain"],
    ["Pears ripen slowly.", "yes"],
    ["2. Fruit", "yes"],
  ]);
  expect(painted("Another part of the reply.", spans)).toEqual([]);
});

it("paints overlapping plain passages once", () => {
  const spans = spansOf(
    cite(markdown, "0:0", "of them are plain prose."),
    cite(markdown, "0:0", "12 of them", "how many"),
  );
  expect(painted(shown, spans)).toEqual([["12 of them are plain prose.", "plain"]]);
});

it("tints a cited table once, and a passage that runs into it up to its start", () => {
  const reply = "Prices below.\n\n| Pear | Plum |\n| --- | --- |\n| two | six |";
  const text = "Prices below.\nPear\tPlum\ntwo\tsix";
  const tableAt = text.indexOf("Pear");
  const table = text.slice(tableAt);
  const [plum, six] = ["Plum", "six"].map((cell) => cite(reply, "0:0", cell));
  expect(painted(text, spansOf(plum!, six!), tableAt)).toEqual([[table, "plain block"]]);
  expect(painted(text, spansOf(cite(reply, "0:0", "six", "+")), tableAt)).toEqual([[table, "yes"]]);
  expect(painted(text, spansOf(six!, cite(reply, "0:0", "Plum", "+")), tableAt)).toEqual([
    [table, "plain block"],
  ]);
  expect(painted(text, spansOf(cite(reply, "0:0", "below.\nPear")), tableAt)).toEqual([
    ["below.\n", "plain"],
    [table, "plain block"],
  ]);
});

it("leaves a passage to the part of the reply it was cited in", () => {
  const reply = [
    "The cache is Redis here.",
    "",
    "<details><summary>More</summary>",
    "",
    "Another Redis there.",
    "",
    "</details>",
  ].join("\n");
  const paths = ["0:0", "1/0:0"] as const;
  const [span] = spansOf(cite(reply, paths[0], "Redis"));
  expect(paths.map((path) => citationsOfView(reply, path, [span!]).length)).toEqual([1, 0]);
});
