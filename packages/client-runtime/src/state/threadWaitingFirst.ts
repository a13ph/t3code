import * as DateTime from "effect/DateTime";

import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWaitingOnUser, type ThreadWaitingOnUserInput } from "./threadStatus.ts";

/** How long a provider keeps a prompt cache warm; a reply inside it is cheaper. */
export const WAITING_FIRST_CACHE_WINDOW_MS = 60 * 60 * 1000;

export type WaitingFirstSortInput = ThreadWaitingOnUserInput &
  Pick<EnvironmentThreadShell, "latestUserMessageAt" | "latestRun" | "updatedAt"> &
  Partial<Pick<EnvironmentThreadShell, "title">> & {
    readonly pendingUserInputAt?: string | null | undefined;
    readonly pendingSubagentRequestAt?: string | null | undefined;
    readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
  };

/** When a thread last did anything, as an ISO time. */
type ActivityTimestamp = (thread: WaitingFirstSortInput) => string | null;

const parseMs = (iso: string | null | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/**
 * When the thread started waiting on the user, in epoch ms: the earliest of its own
 * open request and the one its subagents, side chats or tasks roll up, else its latest
 * activity. Null when none is known.
 */
export function resolveThreadWaitingSinceMs(
  thread: WaitingFirstSortInput,
  activityTimestamp: ActivityTimestamp,
): number | null {
  const request = thread.source?.pendingRuntimeRequest;
  // An auth refresh is not a wait on the user; the pills do not count it either.
  const ownMs =
    request != null && request.kind !== "auth_refresh"
      ? DateTime.toEpochMillis(request.createdAt)
      : parseMs(thread.pendingUserInputAt);
  const subagentMs =
    thread.pendingSubagentRequest == null ? null : parseMs(thread.pendingSubagentRequestAt);
  const sinceMs =
    ownMs === null ? subagentMs : subagentMs === null ? ownMs : Math.min(ownMs, subagentMs);
  if (sinceMs !== null) return sinceMs;
  return parseMs(activityTimestamp(thread));
}

/** A work thread: its title starts with a six-digit id or with `work-`. */
export function isWorkThreadTitle(title: string | null | undefined): boolean {
  const trimmed = (title ?? "").trimStart();
  return /^\d{6}(?!\d)/.test(trimmed) || /^work-/i.test(trimmed);
}

type Waiting<T> = { readonly thread: T; readonly sinceMs: number };

/**
 * Waiting threads first, the rest after in their given order. Waiting work chats lead the
 * other waiting threads. Inside each of the two, waits under an hour lead, closest to the
 * hour first, so a reply lands while the prompt cache is warm; older waits follow oldest
 * first, undated ones last. Ties keep their given order.
 */
export function sortWaitingOnUserFirst<T extends WaitingFirstSortInput>(
  threads: readonly T[],
  nowMs: number,
  activityTimestamp: ActivityTimestamp,
): T[] {
  const groups = {
    work: { fresh: [] as Waiting<T>[], stale: [] as Waiting<T>[] },
    other: { fresh: [] as Waiting<T>[], stale: [] as Waiting<T>[] },
  };
  const rest: T[] = [];
  let waitingCount = 0;
  for (const thread of threads) {
    if (!isThreadWaitingOnUser(thread)) {
      rest.push(thread);
      continue;
    }
    waitingCount += 1;
    const group = isWorkThreadTitle(thread.title) ? groups.work : groups.other;
    const resolvedMs = resolveThreadWaitingSinceMs(thread, activityTimestamp);
    // A start ahead of this clock counts as now: a wait of zero.
    const sinceMs = resolvedMs === null ? null : Math.min(resolvedMs, nowMs);
    if (sinceMs !== null && nowMs - sinceMs < WAITING_FIRST_CACHE_WINDOW_MS) {
      group.fresh.push({ thread, sinceMs });
    } else {
      group.stale.push({ thread, sinceMs: sinceMs ?? Number.POSITIVE_INFINITY });
    }
  }
  if (waitingCount === 0) return [...threads];
  // Array.prototype.sort is stable, so equal start times keep their given order.
  const oldestFirst = (left: Waiting<T>, right: Waiting<T>): number =>
    left.sinceMs < right.sinceMs ? -1 : left.sinceMs > right.sinceMs ? 1 : 0;
  const ordered = (list: Waiting<T>[]) => list.sort(oldestFirst).map(({ thread }) => thread);
  return [
    ...ordered(groups.work.fresh),
    ...ordered(groups.work.stale),
    ...ordered(groups.other.fresh),
    ...ordered(groups.other.stale),
    ...rest,
  ];
}
