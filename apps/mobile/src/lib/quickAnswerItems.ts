import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts";
import {
  findAssistantCitationText,
  type AssistantTextSelector,
  type CitedAssistantSpan,
  type QuickAnswer,
} from "@t3tools/shared/assistantCitations";
import type { M } from "gt-react-native";
import type { RenderedTextChangeEvent, TextHighlight } from "react-native-enriched-markdown";
import {
  collectCitationItems,
  collectMobileAssistantTextSelectors,
} from "./assistantCitationSelection";

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
// Enough of a line to know its item by when a chip or link shows other text further on.
const RECOGNIZABLE_START = 16;

interface QuickAnswerTap {
  readonly selector: AssistantTextSelector;
  /** The item's number, a bullet, or a paragraph sign for a block without either. */
  readonly label: string;
}

/**
 * The item whose number or bullet, or the block whose first word, was tapped. A tap in the gutter
 * beside a line reports the line's first character, so that is where a list item's marker is.
 */
export function findTappedQuickAnswerItem({
  markdown,
  segment,
  path,
  tap,
  m,
}: {
  /** The whole reply, and the part of it at `path` that the tapped view shows. */
  readonly markdown: string;
  readonly segment: string;
  readonly path: string;
  readonly tap: { readonly text: string; readonly index: number };
  readonly m?: M;
}): QuickAnswerTap | null {
  const before = tap.text.slice(0, tap.index);
  const lineStart = before.lastIndexOf("\n") + 1;
  const lineEnd = tap.text.indexOf("\n", tap.index);
  const shown = tap.text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
  const line = normalize(shown);
  if (!line) return null;
  const items = collectCitationItems(segment).filter(
    (item) => tap.index - lineStart <= item.markerEnd,
  );
  const item =
    items.find(({ text }) => normalize(text) === line) ??
    items.find(({ text }) => normalize(text).startsWith(line)) ??
    items.find(
      ({ text }) =>
        line.length >= RECOGNIZABLE_START &&
        normalize(text).startsWith(line.slice(0, RECOGNIZABLE_START)),
    );
  if (!item) return null;
  // The line as shown is what selecting it by hand reports; soft breaks differ from the source.
  const text = normalize(item.text) === line ? shown.trim() : item.text.trim();
  if (text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return null;
  const choices = collectMobileAssistantTextSelectors(markdown, path, text, m);
  const context = normalize(tap.text.slice(0, lineStart));
  const selector = (
    choices.find(({ selector: { prefix } }) => {
      const wanted = prefix.trim();
      return context.endsWith(wanted) || (context !== "" && wanted.endsWith(context));
    }) ?? choices[0]
  )?.selector;
  return selector ? { selector, label: item.label } : null;
}

/** The tapped code block, as selecting all of its code cites it. */
export function findTappedCodeBlock({
  markdown,
  segment,
  path,
  code,
  m,
}: {
  readonly markdown: string;
  readonly segment: string;
  readonly path: string;
  readonly code: string;
  readonly m?: M;
}): QuickAnswerTap | null {
  const wanted = normalize(code);
  const item = collectCitationItems(segment).find(
    ({ text, markerEnd }) => markerEnd === -1 && normalize(text) === wanted,
  );
  if (!item) return null;
  const text = item.text.trim();
  if (text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return null;
  const selector = collectMobileAssistantTextSelectors(markdown, path, text, m)[0]?.selector;
  return selector ? { selector, label: item.label } : null;
}

/** Where a cited passage sits in the text a view shows, or null when it shows it elsewhere. */
export function findShownCitation(
  shown: string,
  selector: AssistantTextSelector,
): { start: number; end: number } | null {
  const match = findAssistantCitationText(shown, selector);
  if (!match) return null;
  // The match counts each run of whitespace as one character.
  let offset = 0;
  let start = -1;
  for (let index = 0; index < shown.length; index += 1) {
    if (/\s/.test(shown[index]!) && index > 0 && /\s/.test(shown[index - 1]!)) continue;
    if (offset === match.start) start = index;
    offset += 1;
    if (offset === match.end) return start === -1 ? null : { start, end: index + 1 };
  }
  return null;
}

/**
 * The cited passages a view shows, each in its answer's color, or the plain one without one.
 * Overlapping plain passages are painted once. A table or code block is tinted whole and over its
 * text, so it gets one tint however many passages of it are cited.
 */
export function citedSpanHighlights(
  shown: Pick<RenderedTextChangeEvent, "text" | "blocks">,
  spans: ReadonlyArray<CitedAssistantSpan>,
  colors: Readonly<Record<QuickAnswer | "plain" | "plainBlock", string>>,
): TextHighlight[] {
  const cited = spans.flatMap(({ citation, answer }) => {
    const range = findShownCitation(shown.text, citation);
    return range ? [{ ...range, answer }] : [];
  });
  return shown.blocks.flatMap((block) => {
    const inBlock = cited
      .map(({ start, end, answer }) => ({
        start: Math.max(start, block.start),
        end: Math.min(end, block.end),
        answer,
      }))
      .filter(({ start, end }) => start < end);
    if (block.kind !== "text") {
      const [first] = inBlock;
      if (!first) return [];
      const answer = inBlock.every((range) => range.answer === first.answer) ? first.answer : null;
      const color = colors[answer ?? "plainBlock"];
      return [{ start: block.start, end: block.end, color, borderRadius: 4 }];
    }
    const plain: Array<{ start: number; end: number }> = [];
    for (const { start, end } of inBlock
      .filter((range) => range.answer === null)
      .sort((a, b) => a.start - b.start)) {
      const last = plain.at(-1);
      if (last && start < last.end) last.end = Math.max(last.end, end);
      else plain.push({ start, end });
    }
    return [
      ...plain.map((range) => ({ ...range, color: colors.plain, borderRadius: 4 })),
      ...inBlock.flatMap(({ start, end, answer }) =>
        answer ? [{ start, end, color: colors[answer], borderRadius: 4 }] : [],
      ),
    ];
  });
}
