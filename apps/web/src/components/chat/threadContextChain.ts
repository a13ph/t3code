import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ScopedThreadRef,
  ThreadChainEntry,
  ThreadContext,
} from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";

/** Where a handoff chain entry leads: its thread, or its note when it names no thread. */
export type ThreadChainTarget =
  | { readonly _tag: "thread"; readonly ref: ScopedThreadRef }
  | { readonly _tag: "note"; readonly path: string };

/** An entry's thread is in the environment it names, else in the one that answered. */
export function threadChainTarget(
  entry: ThreadChainEntry,
  answeringEnvironmentId: EnvironmentId,
): ThreadChainTarget {
  if (entry.thread === undefined) return { _tag: "note", path: entry.path };
  const environmentId = entry.environment ?? answeringEnvironmentId;
  return { _tag: "thread", ref: scopeThreadRef(environmentId, entry.thread) };
}

/** What the header's previous and next controls lead to. */
export interface ThreadChainControls {
  readonly previous: ThreadChainEntry | null;
  /** The first thread after this one. */
  readonly next: ThreadChainEntry | null;
  /** Every next entry, when there is more than one to pick from; empty otherwise. */
  readonly nextMenu: ReadonlyArray<ThreadChainEntry>;
}

export function threadChainControls(context: ThreadContext): ThreadChainControls {
  return {
    previous: context.prev[0] ?? null,
    next: context.next[0] ?? null,
    nextMenu: context.next.length > 1 ? context.next : [],
  };
}

/** The text an entry is shown by: its label, else its note's file name. */
export function threadChainEntryLabel(entry: ThreadChainEntry): string {
  return entry.label || fileBasename(entry.path);
}
