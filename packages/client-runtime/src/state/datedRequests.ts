import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import type { EnvironmentThreadShell } from "./models.ts";

/** A request, and when the earliest request rolled into it was made (epoch ms). */
export type DatedRequest<Kind extends string> = {
  readonly kind: Kind;
  readonly atMs: number | null;
};

/** Dates what a thread asks by its open card. A wait only the user can end has no card or date. */
export function datedRequest<Kind extends string>(
  thread: OrchestrationV2ThreadShell,
  kind: Kind | null,
): DatedRequest<Kind> | null {
  if (kind === null) return null;
  const card = thread.pendingRuntimeRequest;
  const asks = card != null && card.kind !== "auth_refresh";
  return { kind, atMs: asks ? DateTime.toEpochMillis(card.createdAt) : null };
}

export const earlierMs = (left: number | null, right: number | null): number | null =>
  left === null ? right : right === null ? left : Math.min(left, right);

export const sameDatedRequest = (
  left: DatedRequest<string> | undefined,
  right: DatedRequest<string>,
): boolean => left?.kind === right.kind && left.atMs === right.atMs;

/** Whether a presented shell already carries this request time. */
export const isShellDatedAt = (
  shell: Pick<EnvironmentThreadShell, "pendingSubagentRequestAt">,
  atMs: number | null,
): boolean =>
  (shell.pendingSubagentRequestAt == null ? null : Date.parse(shell.pendingSubagentRequestAt)) ===
  atMs;

/** What each thread's requests ask, without the dates, so a new date alone wakes no reader. */
export function createRequestKindsAtom<Kind extends string>(
  datedRequestsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, DatedRequest<Kind>>>,
) {
  return Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, Kind> = new Map();
    return Atom.make((get) => {
      const dated = get(datedRequestsAtom(environmentId));
      const unchanged =
        dated.size === previous.size &&
        Array.from(dated).every(([threadId, { kind }]) => previous.get(threadId) === kind);
      if (!unchanged) {
        previous = new Map(Array.from(dated, ([threadId, { kind }]) => [threadId, kind] as const));
      }
      return previous;
    }).pipe(Atom.withLabel(`environment-pending-subagent-request-kinds:${environmentId}`));
  });
}
