import { ThreadId, type ProviderSessionId, type ProviderThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { keeperDetachedThreads } from "./Adapters/ClaudeKeeperSpawn.ts";
import { adoptedWake, parkedWakeTaskId } from "./ClaudeWakeParking.ts";
import * as ClaudeWakeParkingService from "./ClaudeWakeParkingService.ts";
import type { ProviderSessionReleaseReason } from "./ProviderSessionManager.ts";

/** Parking wakeups at shutdown shares the launcher's 5 s deadline with the releases. */
const SHUTDOWN_WAKE_PARK_TIMEOUT_MS = 1_500;

/** A session a server shutdown left running in t3-keeper (ClaudeKeeperSpawn.ts). */
export function detachedIntoKeeper(
  entry: { readonly attachedThreadIds: ReadonlySet<ThreadId> },
  reason: ProviderSessionReleaseReason,
): boolean {
  if (reason !== "server_shutdown") return false;
  const detached = keeperDetachedThreads();
  return [...entry.attachedThreadIds].some((threadId) => detached.has(threadId));
}

/** Background tasks a released process leaves behind, to take off a thread's list. */
export interface ReleasedRosterTasks {
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThreadId: ProviderThreadId;
  readonly taskIds: ReadonlySet<string>;
}

interface WakeSession {
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
}

/** The session manager's side of the wakeups that outlive a provider process. */
export const make = Effect.fnUntraced(function* <E>(options: {
  readonly sessions: Effect.Effect<ReadonlyMap<string, WakeSession>>;
  readonly writeReleasedRosterEvents: (input: ReleasedRosterTasks) => Effect.Effect<void, E>;
}) {
  // Absent in tests that do not wire it: wakeups then end with their process.
  const wakeParking = yield* Effect.serviceOption(ClaudeWakeParkingService.ClaudeWakeParking);

  /**
   * Hands the wakeups of a closing runtime's processes to T3, and returns the background tasks
   * they were listed as: those are not lost.
   */
  const park = Effect.fn("ProviderSessionManager.parkWakes")(
    function* (entry: Pick<WakeSession, "runtime">, reason: ProviderSessionReleaseReason) {
      const taskIds = new Set<string>();
      const { wakeThreads, providerSessionId } = entry.runtime;
      if (Option.isNone(wakeParking) || wakeThreads === undefined) return taskIds;
      const threads = yield* wakeThreads;
      // A CLI kept mid-turn holds its wakeups past the restart; an idle one is closed.
      const keptMidTurn =
        reason === "server_shutdown" &&
        threads.some(({ threadId }) => {
          const detached = keeperDetachedThreads().get(threadId);
          return detached !== undefined && detached.adapterState !== null;
        });
      if (keptMidTurn) {
        yield* wakeParking.value.dropSuperseded(threads);
        return taskIds;
      }
      for (const row of yield* wakeParking.value.parkBeforeRelease(threads)) {
        taskIds.add(parkedWakeTaskId(row));
      }
      if (reason === "server_shutdown") {
        // The shutdown's recovery reports what the roster still lists to Claude as lost.
        for (const { threadId, providerThreadId } of threads) {
          yield* options.writeReleasedRosterEvents({
            threadId,
            providerSessionId,
            providerThreadId,
            taskIds,
          });
        }
      }
      return taskIds;
    },
    (effect, entry, reason) =>
      (reason === "server_shutdown"
        ? effect.pipe(Effect.timeout(SHUTDOWN_WAKE_PARK_TIMEOUT_MS))
        : effect
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.driver-session.wake-park-failed", {
            providerSessionId: entry.runtime.providerSessionId,
            cause,
          }).pipe(Effect.as(new Set<string>())),
        ),
      ),
  );

  /** Parks what an ended process held, and hands a resumed one its parked jobs. */
  const wire = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime): Effect.Effect<void> => {
    const { adoptWakes, setWakeEvents } = runtime;
    if (Option.isNone(wakeParking) || adoptWakes === undefined || setWakeEvents === undefined) {
      return Effect.void;
    }
    const parking = wakeParking.value;
    return setWakeEvents({
      orphaned: parking.parkOrphaned,
      processStarted: (route) =>
        parking.processStarted(route).pipe(
          Effect.flatMap((rows) =>
            adoptWakes(
              route.nativeSessionId,
              rows.flatMap((row) => adoptedWake(row) ?? []),
            ),
          ),
        ),
    });
  };

  if (Option.isSome(wakeParking)) {
    yield* wakeParking.value.setLiveWakeProbe(
      Effect.fnUntraced(function* (threadId: string) {
        for (const { runtime, attachedThreadIds } of (yield* options.sessions).values()) {
          if (runtime.wakeThreads === undefined) continue;
          if (!attachedThreadIds.has(ThreadId.make(threadId))) continue;
          const live = (yield* runtime.wakeThreads).find((thread) => thread.threadId === threadId);
          if (live !== undefined) return live;
        }
        return null;
      }),
    );
  }

  return {
    park,
    wire,
    /** Before a shutdown's releases, so that a due wakeup is not offered into a queue that dies. */
    stopDelivery: Option.isSome(wakeParking) ? wakeParking.value.stopDelivery : Effect.void,
  };
});
