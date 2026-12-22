import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts";
import { findSectionNumber } from "@t3tools/client-runtime/quick-answers";
import { captureAssistantTextSelection, readAssistantText } from "./assistantTextSelection";

const SOURCE_SELECTOR = "[data-assistant-citation-source]";
const BULLET_STYLES = new Set(["disc", "circle", "square"]);

const BLOCK_SELECTOR =
  "tbody tr, .chat-markdown-codeblock, h1, h2, h3, h4, h5, h6, p:not([data-markdown-alert-label])";

/** Room the marks of a block without a marker take beside it. */
const BLOCK_MARKER_WIDTH = 8;
const BLOCK_MARKER_GAP = 13;

const isText = (node: Node): node is Text => node.nodeType === Node.TEXT_NODE;

/** A number or bullet of a reply in viewport coordinates; `textLeft` is where its text starts. */
export interface QuickAnswerMarker {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly textLeft: number;
  /** The box of a block without a marker, whose marks stand beside it. */
  readonly block?: DOMRect;
}

/** A list item, a heading, a paragraph, a table row, or a code block. */
export function findQuickAnswerItem(target: Element, clientY: number): HTMLElement | null {
  const source = target.closest<HTMLElement>(SOURCE_SELECTOR);
  if (!source) return null;
  // The gutter beside a marker belongs to the list, not to its item.
  const item = target.matches("ul, ol")
    ? [...target.children].find((child) => {
        const rect = child.getBoundingClientRect();
        return clientY >= rect.top && clientY <= rect.bottom;
      })
    : (target.closest("li") ?? target.closest(BLOCK_SELECTOR));
  return item && item !== source && source.contains(item) ? (item as HTMLElement) : null;
}

/** An item's own text, without the lists nested in it. */
function itemChunks(source: HTMLElement, item: HTMLElement) {
  const nested = item.matches("li") ? item.querySelector("ul, ol") : null;
  return readAssistantText(source).chunks.filter(
    ({ node }) =>
      item.contains(node) &&
      (!nested ||
        !(
          nested.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING ||
          nested.contains(node)
        )) &&
      (!isText(node) || node.data.trim() !== ""),
  );
}

/** Captures an item as selecting its text by hand would, or null when it cannot be cited. */
export function captureQuickAnswerItem(viewport: HTMLElement, item: HTMLElement) {
  const source = item.closest<HTMLElement>(SOURCE_SELECTOR);
  if (!source) return null;
  const chunks = itemChunks(source, item);
  const first = chunks[0]?.node;
  const last = chunks.at(-1)?.node;
  if (!first || !last) return null;
  const range = item.ownerDocument.createRange();
  if (isText(first)) {
    range.setStart(first, first.length - first.data.trimStart().length);
  } else {
    range.setStartBefore(first);
  }
  if (isText(last)) {
    range.setEnd(last, last.data.trimEnd().length);
  } else {
    range.setEndAfter(last);
  }
  const captured = captureAssistantTextSelection(viewport, {
    isCollapsed: range.collapsed,
    rangeCount: 1,
    getRangeAt: () => range,
  });
  return captured && captured.selector.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH
    ? captured
    : null;
}

function textRect(node: Text, start: number, end: number): DOMRect | null {
  const range = node.ownerDocument.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range.getClientRects()[0] ?? null;
}

let measureContext: CanvasRenderingContext2D | null = null;

/** An outside list marker has no box a script can read, so its place follows from the font. */
function listMarker(item: HTMLElement, line: DOMRect): QuickAnswerMarker | null {
  const list = item.parentElement;
  const style = getComputedStyle(item);
  if (!list || style.direction === "rtl" || style.listStyleType === "none") return null;
  measureContext ??= document.createElement("canvas").getContext("2d");
  if (!measureContext) return null;
  measureContext.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const textLeft = item.getBoundingClientRect().left;
  const { top, bottom } = line;
  if (BULLET_STYLES.has(style.listStyleType)) {
    // Blink's outside bullet: two thirds of the ascent plus 8px before the text, half as wide.
    const offset = (measureContext.measureText("x").fontBoundingBoxAscent * 2) / 3;
    const left = textLeft - offset - 7;
    return { left, right: left + (offset + 1) / 2, top, bottom, textLeft };
  }
  const value =
    list.tagName === "OL" ? (list as HTMLOListElement).start + [...list.children].indexOf(item) : 1;
  const digits = style.listStyleType === "decimal" ? String(value).length : 1;
  const right = textLeft - measureContext.measureText(" ").width;
  const width = measureContext.measureText(`${"0".repeat(digits)}.`).width;
  return { left: right - width, right, top, bottom, textLeft };
}

/** A row can be scrolled sideways, so its marks stand beside the table's own box. */
function blockBox(item: HTMLElement): DOMRect {
  const box = item.getBoundingClientRect();
  const table = item.closest(".chat-markdown-table-container")?.getBoundingClientRect();
  return table ? new DOMRect(table.left, box.top, table.width, box.height) : box;
}

function blockMarker(item: HTMLElement, first: Node): QuickAnswerMarker | null {
  if (getComputedStyle(item).direction === "rtl") return null;
  const line = isText(first) ? textRect(first, 0, first.length) : null;
  const block = blockBox(item);
  const top = line?.top ?? block.top;
  const right = block.left - BLOCK_MARKER_GAP;
  return {
    left: right - BLOCK_MARKER_WIDTH,
    right,
    top,
    bottom: line?.bottom ?? Math.min(block.bottom, top + 22),
    textLeft: block.left,
    block,
  };
}

/** The bold number that opens a paragraph; plain prose can open with a number of its own. */
function boldLead(item: HTMLElement): Node | null {
  const lead = item.querySelector("strong");
  if (!lead?.firstChild) return null;
  const before = item.ownerDocument.createRange();
  before.setStart(item, 0);
  before.setEndBefore(lead);
  return /^\s*(?:\p{Extended_Pictographic}\uFE0F?)?\s*$/u.test(before.toString())
    ? lead.firstChild
    : null;
}

export function measureQuickAnswerMarker(item: HTMLElement): QuickAnswerMarker | null {
  const source = item.closest<HTMLElement>(SOURCE_SELECTOR);
  const first = source && itemChunks(source, item)[0]?.node;
  if (!first) return null;
  if (item.matches("li")) {
    const line = isText(first) ? textRect(first, 0, first.length) : first.getBoundingClientRect();
    return line && listMarker(item, line);
  }
  const text = item.matches("p")
    ? boldLead(item)
    : item.matches("h1, h2, h3, h4, h5, h6")
      ? first
      : null;
  const number = text && isText(text) ? findSectionNumber(text.data) : null;
  if (!text || !isText(text) || !number) return blockMarker(item, first);
  const rect = textRect(text, number.start, number.end);
  if (!rect) return null;
  const rest = text.data.slice(number.end);
  const gap = rest.length - rest.trimStart().length;
  const next = rest.trim() ? textRect(text, number.end + gap, number.end + gap + 1) : null;
  return {
    left: rect.left,
    right: rect.right,
    top: rect.top,
    bottom: rect.bottom,
    textLeft: next && next.left > rect.right ? next.left : rect.right + 4,
  };
}
