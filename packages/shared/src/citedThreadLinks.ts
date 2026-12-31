import type { ListItem, Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { findAssistantCitationText, type AssistantTextSelector } from "./assistantCitations.ts";
import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";
import { hasThreadLinks, parseThreadLinkHref, type ThreadLink } from "./threadLinks.ts";

function createParser() {
  return unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsPaths);
}
let parser: ReturnType<typeof createParser> | undefined;

export interface CitedThreadLink {
  readonly link: ThreadLink;
  /** The link's own words, for a thread this client cannot name. */
  readonly label: string;
  /** The quoted block asks something and holds the link, or has it under it in its list item. */
  readonly asks: boolean;
}

interface FoundLink {
  readonly link: ThreadLink;
  readonly label: string;
  readonly offset: number;
}

interface Block {
  readonly node: Nodes;
  /** The list items around it, innermost first. */
  readonly items: ReadonlyArray<ListItem>;
  readonly start: number;
  readonly end: number;
}

const normalize = (text: string) => text.replace(/\s+/g, " ");

function isTextBlock(node: Nodes) {
  return (
    node.type === "paragraph" ||
    node.type === "heading" ||
    node.type === "tableRow" ||
    node.type === "code"
  );
}

/** The reply's text as it is shown, with every link by its written label. */
function readBlocks(root: Root) {
  const blocks: Block[] = [];
  const chunks: string[] = [];
  let length = 0;
  let text = "";
  const appendText = (node: Nodes) => {
    if (node.type === "break") text += "\n";
    else if (node.type === "text" || node.type === "inlineCode" || node.type === "code") {
      text += node.value;
    } else if ("children" in node) {
      for (const child of node.children) {
        appendText(child);
        if (child.type === "tableCell") text += "\n";
      }
    }
  };
  const visit = (node: Nodes, items: ReadonlyArray<ListItem>) => {
    if (isTextBlock(node)) {
      const start = length;
      appendText(node);
      // The preceding separator already covers any leading whitespace.
      const chunk = normalize(start === 0 ? text : text.trimStart());
      const end = start + chunk.length;
      const separator = chunk.endsWith(" ") || (start > 0 && !chunk) ? "" : " ";
      chunks.push(chunk, separator);
      length = end + separator.length;
      blocks.push({ node, items, start, end });
      text = "";
    } else if ("children" in node) {
      const inner = node.type === "listItem" ? [node, ...items] : items;
      for (const child of node.children) visit(child, inner);
    }
  };
  visit(root, []);
  return { text: chunks.join(""), blocks };
}

const startOf = (node: Nodes) => node.position?.start.offset ?? 0;

function textOf(node: Nodes): string {
  if ("value" in node) return node.value;
  if (!("children" in node)) return " ";
  return node.children.map(textOf).join(node.type === "tableRow" ? "\n" : "");
}

const ASKS = /❓|[?\uff1f](?=$|[\s"')\]*_])/u;
export const asksSomething = (text: string) => ASKS.test(text);

function linksIn(node: Nodes, skipLists: boolean): FoundLink[] {
  if (node.type === "link") {
    const link = parseThreadLinkHref(node.url);
    return link ? [{ link, label: normalize(textOf(node)).trim(), offset: startOf(node) }] : [];
  }
  return "children" in node
    ? node.children.flatMap((child) =>
        skipLists && child.type === "list" ? [] : linksIn(child, skipLists),
      )
    : [];
}

/** The text around a block's links, whose labels the clients replace with live titles and names. */
function textBetweenLinks(node: Nodes): string[] {
  const parts = [""];
  const visit = (child: Nodes) => {
    if (child.type === "link" || child.type === "image") parts.push("");
    else if ("value" in child) parts[parts.length - 1] += child.value;
    else if (child.type === "break") parts[parts.length - 1] += " ";
    else if ("children" in child) child.children.forEach(visit);
  };
  visit(node);
  return parts.map((part) => normalize(part).trim()).filter((part) => part !== "");
}

/** Whether `quote` is all of a block, whatever its links are labelled by now. */
function quotesWholeBlock(quote: string, node: Nodes) {
  const parts = textBetweenLinks(node);
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  // Too little text of its own to tell the block by.
  if (length < 4 || length * 4 < quote.length) return false;
  let from = 0;
  return parts.every((part) => {
    const at = quote.indexOf(part, from);
    from = at + part.length;
    return at !== -1;
  });
}

/** The nearest links: the block's own, else those of the list items it belongs to, inside out. */
function nearestLinks({ node, items }: Block): CitedThreadLink[] {
  const asking = asksSomething(textOf(node));
  const item = items[0];
  for (const read of [
    () => linksIn(node, true),
    ...items.flatMap((item) => [() => linksIn(item, true), () => linksIn(item, false)]),
  ]) {
    const links = read();
    if (links.length === 0) continue;
    // A link above the question, or in an outer item, may be about something else.
    const end = item?.position?.end.offset ?? node.position?.end.offset ?? 0;
    return links.map(({ link, label, offset }) => ({
      link,
      label,
      asks: asking && offset >= startOf(node) && offset < end,
    }));
  }
  return [];
}

/**
 * The threads linked from the part of a reply that a citation quotes: from the quoted paragraph,
 * heading or table row itself, or else from the list item that holds it. Links elsewhere in the
 * reply say nothing about the quote, so they are left out.
 */
export function citedThreadLinks(
  markdown: string,
  selector: AssistantTextSelector,
): ReadonlyArray<CitedThreadLink> {
  if (!hasThreadLinks(markdown)) return [];
  const { text, blocks } = readBlocks((parser ??= createParser()).parse(markdown));
  const match = findAssistantCitationText(text, selector);
  const quote = normalize(selector.text).trim();
  // A repeated quote with no matching context is ambiguous. Ignoring link labels
  // would discard the unlinked occurrences and could send to the wrong thread.
  if (!match && normalize(text).includes(quote)) return [];
  const quoted = match
    ? blocks.filter((block) => block.start < match.end && block.end > match.start)
    : blocks.filter(
        (block) => linksIn(block.node, true).length > 0 && quotesWholeBlock(quote, block.node),
      );
  const links = quoted.map(nearestLinks);
  // The comment may answer a quoted question that names no thread, and that one is asked here.
  const asksHere = quoted.some(
    ({ node }, index) => links[index]!.length === 0 && asksSomething(textOf(node)),
  );
  return links.flat().map((link) => (asksHere ? { ...link, asks: false } : link));
}
