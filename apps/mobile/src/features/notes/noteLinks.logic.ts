import { noteSelfLookup } from "@t3tools/client-runtime/resolved-links";
import {
  type EnvironmentId,
  isResolvedLinkId,
  isResolverNotePath,
  type LinkResolveResult,
  type ResolvedLink,
} from "@t3tools/contracts";
import { resolveMarkdownLinkPath } from "@t3tools/shared/fileLinks";

import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import type { NoteLinkScope } from "./noteLinkScope";

/** One question for a server's resolver about one link. */
export interface NoteLinkLookup {
  readonly url: string;
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly from: string;
  /** Set for a link to a note file: an answer naming another file is not this link's. */
  readonly path: string | null;
  readonly alias: string | null;
}

const isAbsolute = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
const comparable = (path: string) => {
  const slashed = path.replaceAll("\\", "/");
  return /^[A-Za-z]:/.test(slashed) ? slashed.toLowerCase() : slashed;
};

/** The questions for the links of a piece of markdown: its wikilinks and its links to notes. */
export function noteLinkLookups(
  urls: ReadonlyArray<string>,
  scope: NoteLinkScope,
): ReadonlyArray<NoteLinkLookup> {
  const lookups: NoteLinkLookup[] = [];
  for (const url of urls) {
    const wikilink = scope.wikilinks?.get(url);
    if (wikilink !== undefined) {
      const from = scope.notePath;
      if (from === null || !isResolverNotePath(from) || !isResolvedLinkId(wikilink.target))
        continue;
      lookups.push({
        url,
        environmentId: scope.environmentId,
        id: wikilink.target,
        from,
        path: null,
        alias: wikilink.written,
      });
      continue;
    }
    const link = resolveMarkdownLinkPresentation(url);
    if (link.kind !== "file" || link.line !== undefined) continue;
    if (link.path.startsWith("~")) continue;
    const path = isAbsolute(link.path)
      ? link.path
      : scope.directory === null
        ? null
        : resolveMarkdownLinkPath(link.path, scope.directory);
    const self = path === null ? null : noteSelfLookup(path);
    if (self === null) continue;
    lookups.push({
      url,
      environmentId: (link.environmentId as EnvironmentId | undefined) ?? scope.environmentId,
      id: self.id,
      from: self.from,
      path,
      alias: null,
    });
  }
  return lookups;
}

/**
 * The note each link names after `answers`, one per lookup and undefined while there is none yet.
 * An unavailable answer says nothing, so what a link last showed stays. Returns `kept` itself when
 * nothing changed.
 */
export function keptNoteLinks(
  kept: ReadonlyMap<string, ResolvedLink>,
  lookups: ReadonlyArray<NoteLinkLookup>,
  answers: ReadonlyArray<LinkResolveResult | undefined>,
): ReadonlyMap<string, ResolvedLink> {
  const next = new Map<string, ResolvedLink>();
  lookups.forEach((lookup, index) => {
    const key = noteLinkKey(lookup);
    const answer = answers[index];
    if (answer === undefined || (answer !== null && "unavailable" in answer)) {
      const previous = kept.get(key);
      if (previous !== undefined) next.set(key, previous);
      return;
    }
    if (answer === null) return;
    if (lookup.path !== null && comparable(answer.path) !== comparable(lookup.path)) return;
    next.set(key, answer);
  });
  const same =
    next.size === kept.size &&
    [...next].every(([key, value]) => {
      const previous = kept.get(key);
      return (
        previous !== undefined &&
        previous.path === value.path &&
        previous.mark === value.mark &&
        previous.label === value.label &&
        previous.tone === value.tone
      );
    });
  return same ? kept : next;
}

/** Names what a lookup asks, so an answer kept for one note is never shown for another. */
export function noteLinkKey(lookup: NoteLinkLookup): string {
  return JSON.stringify([lookup.environmentId, lookup.from, lookup.id, lookup.url]);
}

/** The text of a note's chip: its mark, then the link's alias or the note's title. */
export function noteLinkLabel(note: ResolvedLink, alias: string | null): string {
  const name = alias ?? (note.label || note.path.split(/[\\/]/).at(-1) || note.path);
  return note.mark === "" ? name : `${note.mark} ${name}`;
}

/** `path` as a markdown destination the file opener reads back unchanged. */
export function noteDestination(path: string): string {
  return path.replaceAll("%", "%25").replaceAll("#", "%23").replaceAll("?", "%3F");
}
