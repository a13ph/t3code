import { resolvedLinkTooltipLines } from "@t3tools/client-runtime/resolved-links";
import {
  type EnvironmentId,
  type ResolvedLink,
  type ResolvedLinkTone,
  WIKILINK_RESOLVER_SCHEME,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { resolvedLinkLookup } from "../../state/resolvedLinkLookup";
import { useNoteServer } from "../files/noteLinks";
import { useKeptAnswer } from "../files/useNoteLinkLookups";
import { MarkdownFileLink, type MarkdownFileLinkProps } from "./MarkdownFileLink";
import { noteSelfLookup } from "./noteSelfLookup";

// Theme colours only, so the mark follows light, dark and custom themes.
const TONE_CLASS_NAMES: Readonly<Record<ResolvedLinkTone, string>> = {
  normal: "",
  muted: "text-muted-foreground",
  warning: "text-warning",
  danger: "text-destructive",
};

/** What the resolver says the note at `path` is, from the server holding it; null for none. */
function useNoteFileTarget(
  environmentId: EnvironmentId | null,
  path: string,
  resolvesWikilinks: boolean,
): ResolvedLink | null {
  const lookup = environmentId !== null && resolvesWikilinks ? noteSelfLookup(path) : null;
  const result = useEnvironmentQuery(
    lookup !== null && environmentId !== null
      ? resolvedLinkLookup({
          environmentId,
          input: { scheme: WIKILINK_RESOLVER_SCHEME, id: lookup.id, from: lookup.from },
        })
      : null,
  );
  const liveKey = lookup !== null ? `${environmentId}|note-file|${path}` : null;
  const kept = useKeptAnswer(result.isSuccess ? result.data : undefined, liveKey, () =>
    result.refresh(),
  );
  // A hit elsewhere would mark this link with another note's status.
  return kept !== null && kept.path === path ? kept : null;
}

type NoteFileLinkProps = MarkdownFileLinkProps & {
  /** The link's absolute path on the server, as the resolver is asked about it. */
  readonly notePath: string;
  /** The link carries its own text, kept over the note's title. */
  readonly hasOwnLabel: boolean;
};

/** A file link in chat: a link to a note file asks the server's resolver for its status mark. */
export function MarkdownChatFileLink(props: NoteFileLinkProps) {
  if (noteSelfLookup(props.notePath) !== null) return <MarkdownNoteFileLink {...props} />;
  const { notePath: _notePath, hasOwnLabel: _hasOwnLabel, ...linkProps } = props;
  return <MarkdownFileLink {...linkProps} />;
}

/**
 * A file link in chat to a note the server's resolver knows: the note's status mark in front,
 * and its title in place of the file name when the link has no text of its own. Any other file
 * link, and this one while the server answers, is the plain file link.
 */
function MarkdownNoteFileLink(props: NoteFileLinkProps) {
  const { notePath, hasOwnLabel, ...linkProps } = props;
  const messages = useMessages();
  const server = useNoteServer(linkProps.environmentId);
  const target = useNoteFileTarget(linkProps.environmentId, notePath, server.resolvesWikilinks);
  if (target === null) return <MarkdownFileLink {...linkProps} />;
  const label = hasOwnLabel ? linkProps.label : target.label || linkProps.label;
  return (
    <MarkdownFileLink
      {...linkProps}
      label={label}
      tooltipLines={resolvedLinkTooltipLines(target, label, server.label, messages)}
      leadingMark={
        target.mark === ""
          ? undefined
          : { text: target.mark, label: target.tone, className: TONE_CLASS_NAMES[target.tone] }
      }
      labelClassName={target.tone === "muted" ? "text-muted-foreground" : undefined}
    />
  );
}
