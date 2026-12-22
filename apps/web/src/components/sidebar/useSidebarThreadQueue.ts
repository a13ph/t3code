import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isThreadWorking,
  type createInboxReturnTracker,
} from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { registerJumpToLastThread } from "../../jumpToLastThread";
import { readThreadShell } from "../../state/entities";
import {
  buildThreadJumpNumbers,
  resolveLastQueueThreadKey,
  resolveSidebarQueueThreadKeys,
} from "../Sidebar.jumpKeys";
import type { SidebarSection } from "../Sidebar.logic";
import { resolveOldestWaitingThread } from "../Sidebar.park";

const threadRefOf = (thread: EnvironmentThreadShell) =>
  scopeThreadRef(thread.environmentId, thread.id);

/**
 * The sidebar's cards as a queue of threads waiting on the user: the digits its rows show,
 * where the jump-to-last and jump-to-first shortcuts go, and what a settle or snooze opens.
 */
export function useSidebarThreadQueue(input: {
  readonly waitingFirst: boolean;
  readonly orderedRowKeys: readonly string[];
  readonly jumpLabelByKey: ReadonlyMap<string, string>;
  readonly orderedThreadKeys: readonly string[];
  readonly sectionByThreadKey: ReadonlyMap<string, SidebarSection>;
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  /** Pinned and Active in their order with waiting-first off. */
  readonly usualPinnedKeys: readonly string[];
  readonly usualActiveKeys: readonly string[];
  readonly routeRowThreadKey: string | null;
  readonly inboxReturns: Pick<
    ReturnType<typeof createInboxReturnTracker>,
    "isWorking" | "returnedAt"
  >;
  readonly openThread: (threadRef: ScopedThreadRef) => unknown;
}) {
  const {
    waitingFirst,
    orderedRowKeys,
    jumpLabelByKey,
    orderedThreadKeys,
    sectionByThreadKey,
    threadByKey,
    activeThreads,
    pinnedKeys,
    activeKeys,
    usualPinnedKeys,
    usualActiveKeys,
    routeRowThreadKey,
    inboxReturns,
    openThread,
  } = input;
  const alwaysShowJumpHints = useClientSettings((s) => s.sidebarAlwaysShowJumpHints);
  const afterSettleOrSnooze = useClientSettings((s) => s.afterSettleOrSnooze);
  const jumpNumberByKey = buildThreadJumpNumbers(
    alwaysShowJumpHints ? orderedRowKeys : [],
    jumpLabelByKey,
  );
  // The cards waiting on the user, top to bottom; the last-chat shortcuts
  // open the bottom one.
  const queueThreadKeys = resolveSidebarQueueThreadKeys({
    waitingFirst,
    pinnedKeys,
    activeKeys,
    usualPinnedKeys,
    usualActiveKeys,
  });
  // The unpinned cards as the list shows them, so the waiting-first order applies.
  const unpinnedThreadKeys = orderedThreadKeys.filter(
    (threadKey) => sectionByThreadKey.get(threadKey) === "active",
  );
  const queueJumpKeys = {
    "thread.jumpLast": resolveLastQueueThreadKey({
      queueThreadKeys,
      leavingThreadKey: routeRowThreadKey,
    }),
    "thread.jumpFirstUnpinned":
      unpinnedThreadKeys.find((threadKey) => threadKey !== routeRowThreadKey) ?? null,
  };

  const committedRef = useRef({ activeThreads, threadByKey, unpinnedThreadKeys });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to the ref a settle or snooze reads after an await
  useLayoutEffect(() => {
    committedRef.current = { activeThreads, threadByKey, unpinnedThreadKeys };
  });

  const openLastQueueThread = useStableCallback((leavingThreadKey: string | null) => {
    // Waiting-first puts the next thing to do on top, so go there, past working threads.
    const targetKey = waitingFirst
      ? unpinnedThreadKeys.find((threadKey) => {
          const thread = threadByKey.get(threadKey);
          return threadKey !== leavingThreadKey && thread && !isThreadWorking(thread);
        })
      : resolveLastQueueThreadKey({ queueThreadKeys, leavingThreadKey });
    const target = targetKey ? threadByKey.get(targetKey) : undefined;
    if (!target) return false;
    void openThread(threadRefOf(target));
    return true;
  });
  // The composer's send-and-jump shortcut moves on through this.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's last-thread jump in the module-level jumpToLastThread registry
  useEffect(() => registerJumpToLastThread(openLastQueueThread), [openLastQueueThread]);

  /**
   * Snapshots the cards a park may open; the returned function picks one when it moves on.
   * Null while the user's choice is the next row.
   */
  const planWaitingThread = (
    leavingThreadKey: string,
    coParkingKeys: ReadonlySet<string> | undefined,
  ): (() => ScopedThreadRef | null) | null => {
    if (!waitingFirst && afterSettleOrSnooze !== "oldest_waiting") return null;
    const isParking = (threadKey: string) =>
      threadKey === leavingThreadKey || coParkingKeys?.has(threadKey) === true;
    const topCardRefs = committedRef.current.unpinnedThreadKeys.flatMap((threadKey) => {
      const thread = committedRef.current.threadByKey.get(threadKey);
      return thread && !isParking(threadKey) ? [threadRefOf(thread)] : [];
    });
    return () => {
      // Another client can delete, settle or snooze a candidate while the park is pending.
      const now = new Date().toISOString();
      const readWaiting = (threadRef: ScopedThreadRef) => {
        const thread = readThreadShell(threadRef);
        return thread !== null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now })
          ? thread
          : null;
      };
      if (waitingFirst) {
        return (
          topCardRefs.find((threadRef) => {
            const thread = readWaiting(threadRef);
            return thread !== null && !isThreadWorking(thread);
          }) ?? null
        );
      }
      // With nothing waiting, this skips the next row, which may be pinned or working.
      const oldestWaiting = resolveOldestWaitingThread({
        inboxThreads: committedRef.current.activeThreads,
        skip: (thread) => {
          const threadRef = threadRefOf(thread);
          return isParking(scopedThreadKey(threadRef)) || readWaiting(threadRef) === null;
        },
        isWorking: inboxReturns.isWorking,
        returnedAt: inboxReturns.returnedAt,
      });
      return oldestWaiting && threadRefOf(oldestWaiting);
    };
  };

  return { jumpNumberByKey, queueJumpKeys, planWaitingThread };
}
