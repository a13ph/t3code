import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";

import { makeClaudeWakeTracker, type ClaudeWakeTracker } from "../ClaudeWakeParking.ts";
import type { ClaudeLiveQueryContext } from "./ClaudeAdapter.ts";

/**
 * What each native session's process scheduled, with its prompts, and the thread it ran for: T3
 * sends these once no process holds them (ClaudeWakeParking.ts). The effects are untraced: they
 * run per message or inside the adapter's own spans.
 */
export function makeClaudeSessionWakes() {
  const trackers = new Map<string, ClaudeWakeTracker>();
  const routes = new Map<string, ProviderAdapter.ProviderAdapterWakeRoute>();
  let wakeEvents: ProviderAdapter.ProviderAdapterWakeEvents | null = null;

  const trackerFor = (nativeThreadId: string) => {
    const existing = trackers.get(nativeThreadId);
    if (existing !== undefined) return existing;
    const created = makeClaudeWakeTracker();
    trackers.set(nativeThreadId, created);
    return created;
  };

  // ScheduleWakeup calls no live CLI holds: a resumed CLI does not restore them.
  const handOverWakeups = (
    route: ProviderAdapter.ProviderAdapterWakeRoute,
    tracker: ClaudeWakeTracker,
    wakes: ReadonlyArray<ProviderAdapter.ProviderAdapterPendingWake>,
  ) =>
    wakes.length === 0 || wakeEvents === null
      ? Effect.void
      : wakeEvents.orphaned({
          ...route,
          wakes,
          lastWakeupCallAtMs: tracker.lastWakeupCallAtMs(),
        });

  return {
    trackerFor,
    observe: Effect.fnUntraced(function* (nativeThreadId: string, message: unknown) {
      trackerFor(nativeThreadId).observe(message, yield* Clock.currentTimeMillis);
    }),
    /** The user ended this thread's background work, so its wakeups are not sent later. */
    stopped: Effect.fnUntraced(function* (nativeThreadId: string) {
      trackers.get(nativeThreadId)?.stopped(yield* Clock.currentTimeMillis);
    }),
    /** `/clear` moved the process to a new native session. */
    renamed: (fromId: string, toId: string) => {
      const tracker = trackers.get(fromId);
      if (tracker !== undefined) {
        trackers.delete(fromId);
        trackers.set(toId, tracker);
      }
      const route = routes.get(fromId);
      if (route !== undefined) {
        routes.delete(fromId);
        routes.set(toId, { ...route, nativeSessionId: toId });
      }
    },
    processStarted: Effect.fnUntraced(function* (
      route: ProviderAdapter.ProviderAdapterWakeRoute,
      resumed: boolean,
    ) {
      // A native session this thread left is not resumed again, so its jobs end with it.
      for (const [staleNativeId, stale] of routes) {
        if (staleNativeId !== route.nativeSessionId && stale.threadId === route.threadId) {
          routes.delete(staleNativeId);
          trackers.delete(staleNativeId);
        }
      }
      routes.set(route.nativeSessionId, route);
      // A close that timed out: the previous CLI has not handed its wakeups over yet.
      const previousWakes = trackers.get(route.nativeSessionId);
      if (previousWakes !== undefined) {
        const wakeups = previousWakes.takeWakeups();
        previousWakes.processEnded();
        yield* handOverWakeups(route, previousWakes, wakeups);
      }
      // A resumed CLI restores its scheduled jobs; a fresh one has none.
      if (resumed && wakeEvents !== null) yield* wakeEvents.processStarted(route);
    }),
    processEnded: Effect.fnUntraced(function* (input: {
      readonly exit: Exit.Exit<unknown, unknown>;
      readonly route: ProviderAdapter.ProviderAdapterWakeRoute;
      readonly query: ClaudeLiveQueryContext;
      readonly queryContext: Ref.Ref<ClaudeLiveQueryContext | null>;
    }) {
      const { exit, query } = input;
      const current = yield* Ref.get(input.queryContext);
      // A newer CLI of this native session took its wakeups over already.
      if (
        current !== null &&
        current !== query &&
        current.nativeThreadId === query.nativeThreadId
      ) {
        return;
      }
      const tracker = trackers.get(query.nativeThreadId);
      if (tracker === undefined) return;
      // Only a closing session interrupts the query's fiber, and its release parks what the CLI
      // held. Any other end leaves the ScheduleWakeup calls with no process, the one of a
      // cut wake turn too unless that turn was meant to end.
      const released = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
      const orphans = released
        ? []
        : tracker.takeWakeups({ includeFiring: !query.stoppedByUser && !query.stopping });
      tracker.processEnded();
      yield* handOverWakeups(
        { ...input.route, nativeSessionId: query.nativeThreadId },
        tracker,
        orphans,
      );
    }),
    /** The session runtime's side of the wakeups. */
    runtime: {
      // Lists a thread with nothing pending too: a parked wakeup its process replaced since is
      // then dropped.
      wakeThreads: Effect.sync(() =>
        [...routes].map(([nativeThreadId, route]) => ({
          ...route,
          wakes: trackers.get(nativeThreadId)?.wakes() ?? [],
          lastWakeupCallAtMs: trackers.get(nativeThreadId)?.lastWakeupCallAtMs() ?? null,
        })),
      ),
      adoptWakes: (nativeSessionId, wakes) =>
        Effect.sync(() => trackerFor(nativeSessionId).adopt(wakes)),
      setWakeEvents: (events) =>
        Effect.sync(() => {
          wakeEvents = events;
        }),
    } satisfies Pick<
      ProviderAdapter.ProviderAdapterSessionRuntime,
      "wakeThreads" | "adoptWakes" | "setWakeEvents"
    >,
  };
}
