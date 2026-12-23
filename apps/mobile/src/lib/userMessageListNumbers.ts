import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

interface MarkdownNode {
  readonly type: string;
  readonly ordered?: boolean | null | undefined;
  readonly position?:
    | { readonly start?: { readonly offset?: number | undefined } | undefined }
    | undefined;
  readonly children?: ReadonlyArray<MarkdownNode> | undefined;
}

const parser = unified().use(remarkParse).use(remarkGfm);
const ORDERED_MARKER = /[ \t]*\d{1,9}(?=[.)])/y;

/**
 * The native Markdown renderer numbers an ordered list from its first marker only, so a sent
 * "18." "25." would read 18, 19. Escaping each ordered marker leaves the line as plain text with
 * the number that was typed. Code blocks hold no list items, so they stay as written.
 */
export function showTypedListNumbers(markdown: string): string {
  if (!/\d[.)]/.test(markdown)) return markdown;
  const delimiters: number[] = [];
  const visit = (node: MarkdownNode, inOrderedList: boolean) => {
    const offset = node.position?.start?.offset;
    if (inOrderedList && offset !== undefined) {
      ORDERED_MARKER.lastIndex = offset;
      if (ORDERED_MARKER.test(markdown)) delimiters.push(ORDERED_MARKER.lastIndex);
    }
    const ordered = node.type === "list" && node.ordered === true;
    for (const child of node.children ?? []) visit(child, ordered);
  };
  visit(parser.parse(markdown), false);

  let shown = "";
  let copied = 0;
  for (const delimiter of delimiters) {
    shown += `${markdown.slice(copied, delimiter)}\\`;
    copied = delimiter;
  }
  return shown + markdown.slice(copied);
}
