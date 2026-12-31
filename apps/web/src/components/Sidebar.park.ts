import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { inboxActiveOrder } from "@t3tools/client-runtime/state/thread-inbox";

/** Where a settle or snooze moves on to; `go` settles once the route has changed. */
type ParkNavigation = { readonly go: () => Promise<unknown> | void };

/**
 * Settles or snoozes the open thread and moves on once it shows parked, which the
 * optimistic state does before the server replies; otherwise after the server accepts.
 * A refused park returns to the thread unless the user has left where it moved on to.
 */
export async function parkThenMoveOn<R extends { readonly _tag: string }>(input: {
  readonly park: () => Promise<R>;
  readonly moveOn: ParkNavigation | null;
  readonly showsParked: () => boolean;
  readonly location: () => string;
  readonly watchNavigation?: (onChange: () => void) => () => void;
  readonly returnToThread: () => void;
}): Promise<R> {
  const moveOn = input.moveOn;
  const go = async () => {
    await moveOn?.go();
  };
  const parking = input.park();
  if (moveOn === null || !input.showsParked()) {
    const result = await parking;
    if (result._tag === "Success" && input.showsParked()) void go().catch(() => {});
    return result;
  }
  // Where the move landed, or null when it failed.
  let left = false;
  let finished = false;
  let unsubscribe: (() => void) | undefined;
  const landed = go().then(
    () => {
      if (!finished)
        unsubscribe = input.watchNavigation?.(() => {
          left = true;
        });
      return input.location();
    },
    () => null,
  );
  try {
    const result = await parking;
    if (result._tag !== "Success") {
      const at = await landed;
      if (!left && at !== null && input.location() === at) input.returnToThread();
    }
    return result;
  } finally {
    finished = true;
    unsubscribe?.();
  }
}

/**
 * The inbox thread that has waited longest for the user, for the "Oldest waiting" choice after a
 * settle or snooze. Inbox keys sort newest return first, so it has the highest one. Read per
 * thread, because the sorted list places a whole group at its first thread.
 */
export function resolveOldestWaitingThread<
  T extends Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "createdAt" | "unsettledAt" | "latestRun"
  >,
>(input: {
  readonly inboxThreads: readonly T[];
  readonly skip: (thread: T) => boolean;
  readonly isWorking: (thread: T) => boolean;
  readonly returnedAt?: (thread: T) => number | undefined;
}): T | null {
  // A defined return bypasses manual placement while retaining the run's timestamps.
  const order = inboxActiveOrder<T>((thread) => input.returnedAt?.(thread) ?? 0);
  let oldest: { readonly thread: T; readonly key: string } | null = null;
  for (const thread of input.inboxThreads) {
    if (input.skip(thread) || input.isWorking(thread)) continue;
    const key = order.key(thread);
    if (oldest === null || key > oldest.key) oldest = { thread, key };
  }
  return oldest?.thread ?? null;
}
