import { expect, it } from "vite-plus/test";
import { collectMobileAssistantTextSelectors } from "./assistantCitationSelection";
import { findShownCitation, findTappedQuickAnswerItem } from "./quickAnswerItems";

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
].join("\n");
const shown = [
  "2. Fruit",
  "2.1 Apples. Red or green.",
  "Pears ripen slowly.",
  "Same line.",
  "Plums do not.",
  "Same line.",
  "12 of them are plain prose.",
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

it("finds a cited passage in text whose whitespace differs", () => {
  const { selector } = tapAt(shown.indexOf("Pears"))!;
  const spaced = shown.replaceAll("\n", "\n\n");
  const range = findShownCitation(spaced, selector)!;
  expect(spaced.slice(range.start, range.end)).toBe("Pears ripen slowly.");
});
