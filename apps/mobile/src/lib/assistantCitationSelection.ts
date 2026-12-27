import { type M, mSource } from "gt-react-native";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { findSectionNumber } from "@t3tools/client-runtime/quick-answers";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
  type CitedAssistantSpan,
} from "@t3tools/shared/assistantCitations";
import {
  splitCodexArtifactTemplateMarkdown,
  renderCodexInlineDirectivesAsMarkdown,
} from "@t3tools/shared/codexMarkdownDirectives";
import { splitMarkdownDetails } from "./markdownDetails";
import {
  markdownReferenceDefinitions,
  parseMarkdownDocument,
  withReferenceDefinitions,
  type MarkdownNode,
} from "./markdownDocument";

function renderedText(node: MarkdownNode, restoreMath: (value: string) => string): string {
  if (
    node.type === "definition" ||
    node.type === "image" ||
    node.type === "imageReference" ||
    node.type === "html" ||
    (node.type === "code" && node.lang === "mermaid")
  )
    return "";
  if ("value" in node) return restoreMath(node.value);
  if ("children" in node) {
    const inline =
      node.type === "paragraph" ||
      node.type === "heading" ||
      node.type === "link" ||
      node.type === "linkReference" ||
      node.type === "emphasis" ||
      node.type === "strong" ||
      node.type === "delete" ||
      node.type === "tableCell";
    return node.children
      .map((child) => renderedText(child, restoreMath))
      .filter((text) => text.length > 0)
      .join(inline ? "" : "\n");
  }
  return node.type === "break" ? "\n" : "";
}

function parseCitationDocument(markdown: string) {
  const formulas = markdownMathRanges(markdown);
  let marker = "\ue000t3math";
  while (markdown.includes(marker)) marker += "_";
  const tokens = formulas.map((_, index) => `${marker}${index}\ue001`);
  let cursor = 0;
  let prose = "";
  for (const [index, formula] of formulas.entries()) {
    prose += markdown.slice(cursor, formula.start) + tokens[index];
    cursor = formula.end;
  }
  prose += markdown.slice(cursor);
  const restoreMath = (value: string) =>
    value.replace(new RegExp(`${marker}(\\d+)\ue001`, "g"), (_, index: string) => {
      const formula = formulas[Number(index)]!;
      const tex = formula.tex.trim();
      return formula.display ? `\\[\n${tex}\n\\]` : `\\(${tex}\\)`;
    });
  return {
    root: parseMarkdownDocument(prose),
    textOf: (node: MarkdownNode) => renderedText(node, restoreMath),
  };
}

function citationText(markdown: string): string {
  const { root, textOf } = parseCitationDocument(markdown);
  return textOf(root);
}

/**
 * The list items, headings, paragraphs and code blocks of a reply, each with its own text and no
 * nested list. `markerEnd` is where a number written in the text ends; a list draws its markers
 * beside the text, a block without a number has its first word for one, and code none.
 */
export function collectCitationItems(markdown: string) {
  const { root, textOf } = parseCitationDocument(markdown);
  const items: Array<{ text: string; label: string; markerEnd: number }> = [];
  const addBlock = (node: MarkdownNode, numbered: boolean) => {
    const text = textOf(node);
    const number = numbered ? findSectionNumber(text) : null;
    if (number) {
      items.push({
        text,
        label: text.slice(number.start, number.end),
        markerEnd: number.end - 1,
      });
      return;
    }
    const word = /^\s*\S+/.exec(text)?.[0].length ?? 0;
    if (word > 0) items.push({ text, label: "\u00b6", markerEnd: Math.max(word - 1, 2) });
  };
  const visit = (node: MarkdownNode) => {
    if (node.type === "list") {
      for (const [index, item] of node.children.entries()) {
        const nested = item.children.findIndex((child) => child.type === "list");
        // A task's checkbox takes the taps.
        if (typeof item.checked !== "boolean") {
          items.push({
            text: textOf({
              ...item,
              children: nested === -1 ? item.children : item.children.slice(0, nested),
            }),
            label: node.ordered ? `${(node.start ?? 1) + index}.` : "\u2022",
            markerEnd: 0,
          });
        }
        for (const child of item.children) if (child.type === "list") visit(child);
      }
    } else if (node.type === "heading") {
      addBlock(node, true);
    } else if (node.type === "code") {
      const text = textOf(node);
      if (text.trim()) items.push({ text, label: "\u00b6", markerEnd: -1 });
    } else if (node.type === "paragraph") {
      // Plain prose can open with a number too; only a bold one is a section's.
      const [first, second] = node.children;
      const marked =
        first?.type === "text" && /^\p{Extended_Pictographic}\uFE0F?\s*$/u.test(first.value);
      const lead = marked ? second : first;
      addBlock(node, lead?.type === "strong" && findSectionNumber(textOf(lead)) !== null);
    } else if (node.type === "root" || node.type === "blockquote") {
      for (const child of node.children) visit(child);
    }
  };
  visit(root);
  return items;
}

function citationSegments(
  markdown: string,
  path = "",
  definitions = markdownReferenceDefinitions(markdown),
  m: M,
): Array<{ path: string; text: string }> {
  return splitMarkdownDetails(markdown, m).flatMap((block, index) => {
    if (block.kind === "details")
      return citationSegments(block.body, `${path}${index}/`, definitions, m);
    return splitCodexArtifactTemplateMarkdown(block.markdown).flatMap((segment, segmentIndex) =>
      segment.kind === "markdown"
        ? [
            {
              path: `${path}${index}:${segmentIndex}`,
              text: citationText(
                renderCodexInlineDirectivesAsMarkdown(
                  withReferenceDefinitions(segment.markdown, definitions),
                ),
              ),
            },
          ]
        : [],
    );
  });
}

/**
 * The spans the view at `path` may show: without those the whole reply places in another view,
 * whose words this one can hold too.
 */
export function citationsOfView(
  markdown: string,
  path: string,
  spans: ReadonlyArray<CitedAssistantSpan>,
  m: M = mSource,
): ReadonlyArray<CitedAssistantSpan> {
  // Only a fold or an artifact card splits a reply into views, and parsing a long one is slow.
  if (!/<details\b|::artifact-template/i.test(markdown)) return spans;
  const segments = citationSegments(markdown, undefined, undefined, m).filter(
    (segment) => segment.text.trim().length > 0,
  );
  const index = segments.findIndex((segment) => segment.path === path);
  if (segments.length < 2 || index === -1) return spans;
  const normalize = (value: string) => value.replace(/\s+/g, " ");
  const through = (count: number) =>
    normalize(
      segments
        .slice(0, count)
        .map((segment) => segment.text)
        .join("\n"),
    );
  const whole = through(segments.length);
  const end = through(index + 1).length;
  const start = end - normalize(segments[index]!.text).length;
  return spans.filter(({ citation }) => {
    const match = findAssistantCitationText(whole, citation);
    return !match || (match.start < end && match.end > start);
  });
}

function occurrences(text: string, quote: string): number[] {
  const result: number[] = [];
  for (let index = text.indexOf(quote); index !== -1; index = text.indexOf(quote, index + 1))
    result.push(index);
  return result;
}

export function collectMobileAssistantTextSelectors(
  markdown: string,
  path: string,
  text: string,
  m: M = mSource,
) {
  if (!text.trim()) return [];
  const normalize = (value: string) => value.replace(/\s+/g, " ");
  const quote = normalize(text);
  const segments = citationSegments(markdown, undefined, undefined, m).filter(
    (segment) => segment.text.trim().length > 0,
  );
  const segmentIndex = segments.findIndex((segment) => segment.path === path);
  const segment = segments[segmentIndex];
  if (!segment) return [];
  const fullText = normalize(segments.map((entry) => entry.text).join("\n"));
  const throughSegment = segments
    .slice(0, segmentIndex + 1)
    .map((entry) => entry.text)
    .join("\n");
  const offset = normalize(throughSegment).length - normalize(segment.text).length;
  const matches = occurrences(fullText, quote);
  const localMatches = occurrences(normalize(segment.text), quote);
  if (localMatches.length > 20) return [];
  return localMatches.flatMap((localStart) => {
    const start = offset + localStart;
    const index = matches.indexOf(start);
    if (index === -1) return [];
    const selector = createAssistantTextSelector(fullText, start, start + quote.length);
    return selector ? [{ selector: { ...selector, text }, index, count: matches.length }] : [];
  });
}
