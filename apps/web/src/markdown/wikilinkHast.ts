import { findWikilinks, wikilinkHref, wikilinkLabel } from "@t3tools/shared/wikilinks";
import type { ElementContent } from "hast";

/**
 * A note's wikilinks as links that carry the target as written, for a resolver lookup. The text
 * around them goes through `linkText`, which answers null for text it leaves alone.
 */
export function linkWikilinks(
  value: string,
  linkText: (value: string) => ElementContent[] | null,
): ElementContent[] | null {
  const parts: ElementContent[] = [];
  const pushText = (text: string) =>
    parts.push(...(linkText(text) ?? [{ type: "text" as const, value: text }]));
  let offset = 0;
  for (const { start, end, link } of findWikilinks(value)) {
    if (start > offset) pushText(value.slice(offset, start));
    parts.push({
      type: "element",
      tagName: "a",
      properties: {
        href: wikilinkHref(link),
        dataWikilink: link.target,
        ...(link.alias === null ? {} : { dataWikilinkAlias: "" }),
      },
      children: [{ type: "text", value: wikilinkLabel(link) }],
    });
    offset = end;
  }
  if (parts.length === 0) return linkText(value);
  if (offset < value.length) pushText(value.slice(offset));
  return parts;
}

/** A wikilink is read whole, so neighbouring text nodes become one. */
export function joinTextRuns(children: ElementContent[]) {
  for (let index = children.length - 1; index > 0; index--) {
    const before = children[index - 1]!;
    const after = children[index]!;
    if (before.type !== "text" || after.type !== "text") continue;
    const start = before.position?.start;
    const end = after.position?.end;
    children.splice(index - 1, 2, {
      type: "text",
      value: before.value + after.value,
      ...(start && end ? { position: { start, end } } : {}),
    });
  }
}
