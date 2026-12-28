import type { ScopedThreadRef } from "@t3tools/contracts";
import { type FrontmatterProperty, propertyMarkdown } from "@t3tools/shared/markdownFrontmatter";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useTheme } from "~/hooks/useTheme";

import { type NoteLinks, ResolvedTargetChip } from "./noteLinks";
import { useNoteBacklinks } from "./useNoteLinkLookups";

const PROPERTIES_OPEN_STORAGE_KEY = "t3code.noteProperties.open";

// Each item keyed by its name and how many times the name came before, since hand-written
// frontmatter can repeat a key and a resolver can list a note twice.
function withOccurrenceKeys<A>(
  items: ReadonlyArray<A>,
  nameOf: (item: A) => string,
): ReadonlyArray<readonly [string, A]> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const name = nameOf(item);
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return [`${name}#${count}`, item] as const;
  });
}

/**
 * The note's frontmatter, folded under one line, and the notes that link to it. Values keep
 * their wikilinks and URLs as links; the rest shows as written.
 */
export function NoteProperties(props: {
  readonly properties: ReadonlyArray<FrontmatterProperty>;
  readonly noteLinks: NoteLinks;
  readonly threadRef: ScopedThreadRef;
  readonly renderValue: (markdown: string) => ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useLocalStorage(PROPERTIES_OPEN_STORAGE_KEY, false, Schema.Boolean);
  const backlinks = useNoteBacklinks(props.noteLinks);
  const { resolvedTheme } = useTheme();
  const shown = props.properties.filter((property) => property.values.length > 0);
  const linkedFrom = backlinks ?? [];
  return (
    <details
      className="group mb-4 rounded-md border border-border/70 bg-card/40 text-xs"
      data-note-properties
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-1.5 text-muted-foreground select-none">
        <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
        <span>
          {linkedFrom.length > 0
            ? gt`Properties (${{ count: shown.length }}), linked from ${{ linkedCount: linkedFrom.length }}`
            : gt`Properties (${{ count: shown.length }})`}
        </span>
      </summary>
      <dl className="grid grid-cols-[minmax(6rem,max-content)_1fr] gap-x-3 gap-y-1 border-t border-border/60 px-3 py-2">
        {withOccurrenceKeys(shown, (property) => property.key).map(([rowKey, property]) => (
          <div key={rowKey} className="contents">
            <dt className="pt-0.5 font-mono break-all text-muted-foreground">{property.key}</dt>
            <dd className="min-w-0 [&_.chat-markdown]:text-xs [&_p]:my-0 [&_ul]:my-0">
              {props.renderValue(propertyMarkdown(property))}
            </dd>
          </div>
        ))}
        {linkedFrom.length > 0 ? (
          <div className="contents" data-note-linked-from>
            <dt className="pt-0.5 text-muted-foreground">{gt`linked from`}</dt>
            <dd className="flex min-w-0 flex-col items-start gap-0.5">
              {withOccurrenceKeys(linkedFrom, (link) => link.path).map(([rowKey, link]) => (
                <ResolvedTargetChip
                  key={rowKey}
                  noteLinks={props.noteLinks}
                  target={link}
                  label={link.label || link.path}
                  href={link.path}
                  copyMarkdown={`[${(link.label || link.path).replace(/[\\[\]]/g, "\\$&")}](<${link.path}>)`}
                  threadRef={props.threadRef}
                  theme={resolvedTheme}
                />
              ))}
            </dd>
          </div>
        ) : null}
      </dl>
    </details>
  );
}
