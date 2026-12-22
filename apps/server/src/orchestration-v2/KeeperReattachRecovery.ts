import {
  CommandId,
  isOrchestrationV2WorkActive,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  closeKeeperThread,
  dropDetachedTurnState,
  keeperDetachedThreads,
  listKeeperThreads,
} from "./Adapters/ClaudeKeeperSpawn.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type {
  isAppOwnedDelegation,
  ProviderRuntimeRecoveryError,
} from "./ProviderRuntimeRecoveryService.ts";
import { restartStopRequested } from "./RestartContinuation.ts";

/** Effects a reconcile cancels: those of the process that ended, and its reattach. */
export const RECONCILE_CANCELLED_EFFECT_TYPES = [
  ...EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
  "provider-turn.reattach",
] as const satisfies ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2["type"]>;

export const keeperReattachCommandId = (
  runId: OrchestrationV2ThreadProjection["runs"][number]["id"],
) => CommandId.make(`command:keeper-reattach:${runId}`);

/**
 * Closes, all at once, each CLI shutdown left in t3-keeper for a thread that
 * got no reattach record. Returns the handles it closed.
 */
export async function closeUnrecordedKeeperThreads(
  detached: ReadonlyMap<string, { readonly handle: string }>,
  recorded: ReadonlySet<string>,
  close: (handle: string) => Promise<boolean>,
): Promise<ReadonlyArray<string>> {
  const handles = [...detached]
    .filter(([threadId]) => !recorded.has(threadId))
    .map(([, thread]) => thread.handle);
  await Promise.all(handles.map((handle) => close(handle)));
  return handles;
}

/** What the recovery service lends, so that this file imports no value from it. */
interface RecoveryOptions {
  readonly nonterminalRuns: (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
  ) => ProjectionStore.ProjectionRuntimeRecoveryState["runs"];
  readonly isAppOwnedDelegation: typeof isAppOwnedDelegation;
  readonly RecoveryError: typeof ProviderRuntimeRecoveryError;
}

/**
 * The run a t3-keeper reattach can continue: the thread's only unfinished run, running a root turn
 * with nothing waiting on an answer. Its own subagents go on in the same CLI. A native subagent an
 * earlier run left would not be routed to it, so it refuses.
 */
function keeperReattachableRun(
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
  options: RecoveryOptions,
) {
  const unfinished = options.nonterminalRuns(projection);
  const run = unfinished[0];
  if (unfinished.length !== 1 || run === undefined || run.status !== "running") return undefined;
  if (projection.runtimeRequests.some((request) => request.status === "pending")) return undefined;
  if (
    (projection.subagents ?? []).some(
      (subagent) =>
        subagent.runId !== run.id &&
        !options.isAppOwnedDelegation(subagent) &&
        isOrchestrationV2WorkActive(subagent.status),
    )
  )
    return undefined;
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const providerTurn = projection.providerTurns.find(
    (candidate) => candidate.runAttemptId === attempt?.id && candidate.status === "running",
  );
  return attempt?.status === "running" && providerTurn !== undefined ? run : undefined;
}

/**
 * The recovery service's side of a CLI in t3-keeper: a shutdown records which turns the next server
 * goes on with, and a reconcile leaves those alone and closes the other CLIs.
 */
export const make = Effect.fnUntraced(function* (options: RecoveryOptions) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;

  /** `keeperReattachableRun`, unless a Stop was asked for: a reattached turn would ignore it. */
  const unstoppedReattachableRun = Effect.fn(
    "ProviderRuntimeRecoveryService.unstoppedReattachableRun",
  )(function* (projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
    const run = keeperReattachableRun(projection, options);
    if (run === undefined) return undefined;
    const stopped = yield* restartStopRequested(
      projections.getThreadRecords,
      projection.thread,
      run,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new options.RecoveryError({
            operation: "read-projections",
            threadId: projection.thread.id,
            cause,
          }),
      ),
    );
    return stopped ? undefined : run;
  });

  // The CLIs the last shutdown closes instead of leaving them to a reattach.
  let closingKeeperThreads: Promise<unknown> = Promise.resolve();

  // A reattach recorded at shutdown for this thread's running run and the
  // keeper handle it still has.
  const awaitsKeeperReattach = Effect.fn("ProviderRuntimeRecoveryService.awaitsKeeperReattach")(
    function* (projection: ProjectionStore.ProjectionRuntimeRecoveryState, handle: string) {
      const run = yield* unstoppedReattachableRun(projection);
      if (run === undefined) return false;
      const effects = yield* outbox.listByCommandId(keeperReattachCommandId(run.id)).pipe(
        Effect.mapError(
          (cause) =>
            new options.RecoveryError({
              operation: "reconcile",
              threadId: projection.thread.id,
              cause,
            }),
        ),
      );
      return effects.some(
        (effect) =>
          effect.status === "pending" &&
          effect.request.type === "provider-turn.reattach" &&
          effect.request.runId === run.id &&
          effect.request.handle === handle,
      );
    },
  );

  // Shutdown, before the sessions are released: for each thread whose CLI
  // was left in t3-keeper mid-turn, records the reattach the next server runs.
  const record = Effect.gen(function* () {
    const recorded = new Set<ThreadId>();
    for (const [rawThreadId, detached] of keeperDetachedThreads()) {
      const threadId = ThreadId.make(rawThreadId);
      if (detached.adapterState === null) continue;
      yield* Effect.gen(function* () {
        const projection = yield* projections.getRuntimeRecoveryProjection(threadId);
        const run = yield* unstoppedReattachableRun(projection);
        if (run === undefined) return;
        const now = DateTime.formatIso(yield* DateTime.now);
        const commandId = keeperReattachCommandId(run.id);
        // A reattach this server was still running when the shutdown cut it
        // would hold the thread's effect lane; the new record replaces it.
        yield* outbox.signalCancellations(
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-turn.reattach"],
            reason: "Replaced by the reattach recorded at the next shutdown.",
          }),
        );
        yield* eventSink.writeWithEffects({
          commandId,
          events: [],
          effects: [
            {
              id: `effect:keeper-reattach:${run.id}:${now}`,
              commandId,
              threadId,
              request: {
                type: "provider-turn.reattach",
                runId: run.id,
                handle: detached.handle,
                adapterState: detached.adapterState,
              },
            },
          ],
        });
        recorded.add(threadId);
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("Failed to record a t3-keeper reattach", { threadId, cause }),
        ),
      );
    }
    // Detached, but no next server will take it up: close it now, as a shutdown without t3-keeper
    // would, so it does not work on unseen. The shutdown's reconcile waits for it, since a CLI slow
    // to exit must not use up the time the sessions need to be released.
    const env = yield* HostProcess.Environment;
    closingKeeperThreads = closeUnrecordedKeeperThreads(
      keeperDetachedThreads(),
      recorded,
      (handle) => closeKeeperThread(handle, { env }),
    );
    // The release of their sessions then parks the wakeups these CLIs held.
    for (const threadId of keeperDetachedThreads().keys()) {
      if (!recorded.has(ThreadId.make(threadId))) dropDetachedTurnState(threadId);
    }
    return recorded;
  });

  // Shutdown leaves alone a thread whose CLI it left in t3-keeper; startup
  // leaves it to its reattach while the keeper still holds that CLI.
  const beginReconcile = Effect.fnUntraced(function* (trigger: "startup" | "shutdown") {
    const env = yield* HostProcess.Environment;
    const keeperThreads =
      trigger === "startup"
        ? yield* Effect.promise(() => listKeeperThreads({ env }))
        : new Map(
            [...keeperDetachedThreads()].map(([threadId, detached]) => [
              threadId,
              { handle: detached.handle },
            ]),
          );
    // A crash records no reattach, and a CLI the keeper still holds then must not work on beside
    // the run's continuation.
    const abandonedHandles: string[] = [];
    return {
      leavesToReattach: Effect.fnUntraced(function* (
        projection: ProjectionStore.ProjectionRuntimeRecoveryState,
        threadId: ThreadId,
      ) {
        const keeperThread = keeperThreads?.get(threadId);
        if (keeperThread === undefined) return false;
        if (yield* awaitsKeeperReattach(projection, keeperThread.handle)) return true;
        if (trigger === "startup") abandonedHandles.push(keeperThread.handle);
        return false;
      }),
      closeAbandoned: Effect.suspend(() =>
        Effect.forEach(
          abandonedHandles,
          (handle) => Effect.promise(() => closeKeeperThread(handle, { env })),
          { concurrency: "unbounded", discard: true },
        ),
      ),
    };
  });

  return {
    /** Runs before the sessions are released. Returns the threads whose turns go on. */
    record,
    beginReconcile,
    /** Waits for the CLIs `record` began to close. */
    closed: Effect.promise(() => closingKeeperThreads),
  };
});
