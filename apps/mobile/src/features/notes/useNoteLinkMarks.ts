import { useAtomValue } from "@effect/atom-react";
import { resolvesWikilinks } from "@t3tools/client-runtime/resolved-links";
import { createLinkResolverEnvironmentAtoms } from "@t3tools/client-runtime/state/link-resolver";
import {
  type ResolvedLink,
  type ResolvedLinkTone,
  WIKILINK_RESOLVER_SCHEME,
} from "@t3tools/contracts";
import { wikilinkFilePath } from "@t3tools/shared/wikilinks";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { use, useCallback, useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { contextChipPresentation } from "../../lib/composerChipPresentation";
import { markdownFileIconSource } from "../../lib/markdownFileIcons";
import { resolveMarkdownFileIcon } from "../../lib/markdownLinks";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import type { MarkdownLinkCustomization } from "../../native/SelectableMarkdownText.types";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import {
  keptNoteLinks,
  type NoteLinkLookup,
  noteDestination,
  noteLinkKey,
  noteLinkLabel,
  noteLinkLookups,
} from "./noteLinks.logic";
import { NoteLinkScopeContext } from "./noteLinkScope";

const resolveAtom = createLinkResolverEnvironmentAtoms(connectionAtomRuntime).resolve;

// A note's status changes while its link is on screen. The web asks at the same interval.
const REFRESH_MS = 15_000;

const lookupAtom = (lookup: NoteLinkLookup) =>
  resolveAtom({
    environmentId: lookup.environmentId,
    input: { scheme: WIKILINK_RESOLVER_SCHEME, id: lookup.id, from: lookup.from },
  });

const shownLookups = new Set<ReadonlyArray<NoteLinkLookup>>();
let stopRefreshing: (() => void) | null = null;

function refreshShownLookups() {
  if (AppState.currentState !== "active") return;
  const atoms = new Set([...shownLookups].flatMap((lookups) => lookups.map(lookupAtom)));
  for (const atom of atoms) appAtomRegistry.refresh(atom);
}

/** Keeps `lookups` fresh while shown, and on return to the app. */
function refreshWhileShown(lookups: ReadonlyArray<NoteLinkLookup>): () => void {
  shownLookups.add(lookups);
  if (stopRefreshing === null) {
    const timer = setInterval(refreshShownLookups, REFRESH_MS);
    const subscription = AppState.addEventListener("change", refreshShownLookups);
    stopRefreshing = () => {
      clearInterval(timer);
      subscription.remove();
    };
  }
  return () => {
    shownLookups.delete(lookups);
    if (shownLookups.size > 0) return;
    stopRefreshing?.();
    stopRefreshing = null;
  };
}

/**
 * The links of a piece of markdown that name notes, shown as the server's resolver says: the
 * status mark and title. A wikilink with no answer shows what was written, and every other link
 * keeps `fallback`. `destination` is where a press goes, which for a wikilink is the file the
 * resolver found.
 */
export function useNoteLinkMarks(
  urls: ReadonlyArray<string>,
  fallback: ((url: string) => MarkdownLinkCustomization | undefined) | undefined,
): {
  readonly linkCustomization: ((url: string) => MarkdownLinkCustomization | undefined) | undefined;
  readonly destination: (url: string) => string;
} {
  const scope = use(NoteLinkScopeContext);
  const theme = useUniwindTheme();
  // Compared by value: the scope and the links are new objects on most renders.
  const key = JSON.stringify(scope === null ? [] : noteLinkLookups(urls, scope));
  const lookups = useMemo(() => JSON.parse(key) as ReadonlyArray<NoteLinkLookup>, [key]);
  const answersAtom = useMemo(
    () =>
      Atom.make((get) =>
        lookups.map((lookup) =>
          resolvesWikilinks(get(serverEnvironment.configValueAtom(lookup.environmentId)))
            ? Option.getOrUndefined(AsyncResult.value(get(lookupAtom(lookup))))
            : null,
        ),
      ),
    [lookups],
  );
  const answers = useAtomValue(answersAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the shared refresh timer in step with the links on screen
  useEffect(() => {
    if (lookups.length === 0) return;
    return refreshWhileShown(lookups);
  }, [lookups]);

  const [kept, setKept] = useState<ReadonlyMap<string, ResolvedLink>>(() => new Map());
  const shown = keptNoteLinks(kept, lookups, answers);
  if (shown !== kept) setKept(shown);

  const notes = useMemo(
    () =>
      new Map(
        lookups.flatMap((lookup) => {
          const note = shown.get(noteLinkKey(lookup));
          return note === undefined ? [] : [[lookup.url, { note, lookup }] as const];
        }),
      ),
    [lookups, shown],
  );
  const colors: Readonly<Record<ResolvedLinkTone, string | undefined>> = {
    normal: undefined,
    muted: theme["--color-foreground-muted"],
    warning: theme["--color-warning-foreground"],
    danger: theme["--color-danger-foreground"],
  };
  const { muted, warning, danger } = colors;
  const wikilinks = scope?.wikilinks;
  const linkCustomization = useCallback(
    (url: string): MarkdownLinkCustomization | undefined => {
      const found = notes.get(url);
      if (found === undefined) {
        const wikilink = wikilinks?.get(url);
        if (wikilink === undefined) return fallback?.(url);
        return {
          label: wikilink.label,
          icon: markdownFileIconSource(resolveMarkdownFileIcon(wikilinkFilePath(wikilink.target))),
          chip: { accent: contextChipPresentation("mention").accent, tintsIcon: false },
        };
      }
      const color = { normal: undefined, muted, warning, danger }[found.note.tone];
      return {
        label: noteLinkLabel(found.note, found.lookup.alias),
        ...(color === undefined ? {} : { color }),
      };
    },
    [notes, wikilinks, fallback, muted, warning, danger],
  );
  const destination = (url: string) => {
    const found = notes.get(url);
    return found === undefined || found.lookup.path !== null
      ? url
      : noteDestination(found.note.path);
  };
  return {
    linkCustomization: notes.size === 0 && !wikilinks?.size ? fallback : linkCustomization,
    destination,
  };
}
