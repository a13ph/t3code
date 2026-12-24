/** The little of a DOM that reading a tracker's pages takes, over parse5, plus Markdown out. */
import { type DefaultTreeAdapterTypes, parse } from "parse5";

export type Node = DefaultTreeAdapterTypes.Node;
export type Element = DefaultTreeAdapterTypes.Element;

export const parsePage = (html: string): Node => parse(html);

const isElement = (node: Node): node is Element => "tagName" in node;
const children = (node: Node): ReadonlyArray<Node> => ("childNodes" in node ? node.childNodes : []);

/** The element children of a node. */
export const elements = (node: Node): Element[] => children(node).filter(isElement);

export const attr = (element: Element, name: string): string | undefined =>
  element.attrs.find((candidate) => candidate.name === name)?.value;

export const classes = (element: Element): ReadonlyArray<string> =>
  (attr(element, "class") ?? "").split(/\s+/u).filter((name) => name.length > 0);

/** `tag`, `.class`, `#id` or a mix (`td.subject`, `div#content`). */
function matcher(selector: string): (element: Element) => boolean {
  const [, tag, rest] = /^([a-z0-9]*)(.*)$/u.exec(selector)!;
  const parts = rest!.match(/[.#][^.#]+/gu) ?? [];
  return (element) =>
    (tag === "" || element.tagName === tag) &&
    parts.every((part) =>
      part.startsWith("#")
        ? attr(element, "id") === part.slice(1)
        : classes(element).includes(part.slice(1)),
    );
}

/** Every descendant matching the selector, in document order. */
export function all(root: Node | undefined, selector: string): Element[] {
  if (root === undefined) return [];
  const matches = matcher(selector);
  const found: Element[] = [];
  const visit = (node: Node) => {
    for (const child of children(node)) {
      if (isElement(child) && matches(child)) found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

export const first = (root: Node | undefined, selector: string): Element | undefined =>
  all(root, selector)[0];

function rawText(node: Node): string {
  if ("value" in node) return node.value;
  if (isElement(node) && (node.tagName === "script" || node.tagName === "style")) return "";
  return children(node).map(rawText).join("");
}

/** The words of a node on one line. */
export const text = (node: Node | undefined): string =>
  node === undefined ? "" : rawText(node).replace(/\s+/gu, " ").trim();

const SKIPPED = new Set(["script", "style", "svg", "button", "form", "input", "select"]);

function inline(node: Node, base: string): string {
  if ("value" in node) return node.value.replace(/\s+/gu, " ").replace(/([\\`*_[\]<>])/gu, "\\$1");
  if (!isElement(node) || SKIPPED.has(node.tagName)) return "";
  const inner = () =>
    children(node)
      .map((child) => inline(child, base))
      .join("");
  switch (node.tagName) {
    case "br":
      return "\\\n";
    case "strong":
    case "b": {
      const body = inner().trim();
      return body && `**${body}**`;
    }
    case "em":
    case "i": {
      const body = inner().trim();
      return body && `*${body}*`;
    }
    case "code":
    case "tt":
      return `\`${rawText(node)}\``;
    case "img":
    case "a": {
      const target = attr(node, node.tagName === "img" ? "src" : "href");
      const label = node.tagName === "img" ? (attr(node, "alt") ?? "image") : inner().trim();
      const url = target === undefined ? null : URL.parse(target, base);
      // A page's own anchors and script links mean nothing outside it.
      return url === null || !/^https?:$/u.test(url.protocol) || target!.startsWith("#")
        ? label
        : label && `[${label}](${url.href})`;
    }
    default:
      return inner();
  }
}

const BLOCKS = new Set([
  "p",
  "div",
  "ul",
  "ol",
  "pre",
  "blockquote",
  "table",
  "hr",
  "dl",
  "section",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

function blocks(node: Node, base: string): string[] {
  const out: string[] = [];
  let run = "";
  const flush = () => {
    const body = run.trim().replace(/\\$/u, "");
    if (body) out.push(body);
    run = "";
  };
  for (const child of children(node)) {
    if (!isElement(child) || !BLOCKS.has(child.tagName)) {
      run += inline(child, base);
      continue;
    }
    flush();
    const tag = child.tagName;
    if (/^h[1-6]$/u.test(tag)) {
      const title = inline(child, base).replace(/¶/gu, "").trim();
      if (title) out.push(`${"#".repeat(Number(tag[1]))} ${title}`);
    } else if (tag === "pre") {
      out.push(`\`\`\`\n${rawText(child).replace(/\n+$/u, "")}\n\`\`\``);
    } else if (tag === "hr") {
      out.push("---");
    } else if (tag === "ul" || tag === "ol") {
      const items = children(child)
        .filter((item): item is Element => isElement(item) && item.tagName === "li")
        .map((item, index) => {
          const marker = tag === "ol" ? `${index + 1}. ` : "- ";
          return (
            marker +
            blocks(item, base)
              .join("\n")
              .replace(/\n/gu, `\n${" ".repeat(marker.length)}`)
          );
        });
      if (items.length > 0) out.push(items.join("\n"));
    } else if (tag === "blockquote") {
      out.push(blocks(child, base).join("\n\n").replace(/^/gmu, "> "));
    } else if (tag === "table") {
      const rows = all(child, "tr").map((row) =>
        children(row)
          .filter((cell): cell is Element => isElement(cell) && /^t[dh]$/u.test(cell.tagName))
          .map((cell) => inline(cell, base).replace(/\|/gu, "\\|").replace(/\\?\n/gu, " ").trim()),
      );
      const width = Math.max(0, ...rows.map((row) => row.length));
      if (width > 0) {
        const line = (cells: ReadonlyArray<string>) =>
          `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
        out.push(
          [line(rows[0]!), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n"),
        );
      }
    } else {
      out.push(...blocks(child, base));
    }
  }
  flush();
  return out;
}

/** Rendered wiki text back as Markdown, with links resolved against the page. */
export const markdown = (node: Node | undefined, base: string): string =>
  node === undefined ? "" : blocks(node, base).join("\n\n");
