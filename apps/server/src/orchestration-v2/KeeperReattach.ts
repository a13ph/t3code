import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { withTurnStartLeases, withTurnStartReservation } from "../workspace/workspaceLease.ts";
import { closeKeeperThread, listKeeperThreads } from "./Adapters/ClaudeKeeperSpawn.ts";
import * as EventSink from "./EventSink.ts";
import { isUnreadSteer } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  cancelledItem,
  isAppOwnedDelegation,
  isAppOwnedDelegationItem,
} from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

/** A t3-keeper reattach that cannot go on; the run is written off instead. */
class KeeperReattachAbandoned extends Schema.TaggedError<KeeperReattachAbandoned>()(
  "KeeperReattachAbandoned",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isKeeperReattachAbandoned = Schema.is(KeeperReattachAbandoned);

export interface KeeperReattachInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly handle: string;
  readonly adapterState: unknown;
}

type RunControls = Required<
  Pick<
    RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    | "loadInheritedBackgroundTurnItems"
    | "readLatestProviderTurnOrdinal"
    | "shouldStartProviderTurn"
    | "shouldFinalizeRun"
    | "hasUnpairedRunInterruptRequest"
    | "loadRunInterruptReason"
    | "hasWorkspaceMoved"
    | "loadUnsettledWork"
  >
>;

/**
 * Continues a running run in the provider process a server shutdown left in t3-keeper: its later
 * output lands in the same run, which then completes as usual. A run that cannot be continued is
 * cancelled, as a restart without t3-keeper does.
 */
export const make = Effect.fnUntraced(function* <StartError, RootsError>(options: {
  readonly makeRunControls: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: OrchestrationV2RunAttempt["id"];
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
    readonly runOrdinal: number;
    readonly worktreePath: string | null;
    readonly inheritedBackgroundTurnItems: ReturnType<
      typeof RunExecutionService.selectInheritedBackgroundTurnItems
    >;
  }) => RunControls;
  readonly sharedCheckoutRoots: (
    project: ProjectStore.ProjectRow,
    policyPaths: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly roots: ReadonlyArray<string> }, RootsError>;
  readonly startError: (runId: RunId, cause: unknown) => StartError;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const path = yield* Path.Path;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
  const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;

  // A failed reattach ends the run as a restart without t3-keeper does: cancelled, with the
  // restart continuation recorded, so "Continue where you left off." resumes it when the setting
  // and the chain limit allow. The kept CLI is closed so it does not work on beside it.
  const writeOffReattach = Effect.fn("orchestrationV2.providerTurnStart.writeOffReattach")(
    function* (
      input: Pick<KeeperReattachInput, "threadId" | "runId" | "handle">,
      cause: Cause.Cause<unknown>,
    ) {
      const { runId } = input;
      const error = Cause.squash(cause);
      const reason = isKeeperReattachAbandoned(error)
        ? error.reason
        : "the reattach failed before the turn was running again.";
      yield* Effect.logWarning("t3-keeper reattach failed", { runId, reason, cause });
      const env = yield* HostProcess.Environment;
      yield* Effect.promise(() => closeKeeperThread(input.handle, { env }));
      const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined || run.status !== "running") return;
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      if (attempt === undefined || rootNode === undefined) return;
      const threadId = projection.thread.id;
      // The turn start context holds only the run's root node and no subagents.
      const live = yield* projectionStore.getRuntimeRecoveryProjection(threadId);
      const now = yield* DateTime.now;
      const allocateEventId = () => idAllocator.allocate.event({ threadId });
      const open = (record: { readonly status: string }) =>
        record.status === "pending" ||
        record.status === "starting" ||
        record.status === "running" ||
        record.status === "waiting";
      // Delegated tasks run in processes of their own and go on.
      const delegatedNodeIds = new Set(
        live.subagents.flatMap((subagent) => (isAppOwnedDelegation(subagent) ? [subagent.id] : [])),
      );
      const lost: OrchestrationV2TurnItem = {
        id: idAllocator.derive.runSignalTurnItem({ runId, signal: "keeper-reattach-failure" }),
        threadId,
        runId,
        nodeId: rootNode.id,
        providerThreadId: run.providerThreadId,
        providerTurnId:
          projection.providerTurns.find((turn) => turn.runAttemptId === attempt.id)?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: Math.max(0, ...projection.turnItems.map((candidate) => candidate.ordinal)) + 1,
        status: "failed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        title: "Turn lost in a server restart",
        failure: makeProviderFailure({
          class: "provider_error",
          message: `The turn could not be continued after the server restarted: ${reason}`,
        }),
      };
      const payloads = [
        ...projection.turnItems
          .filter(
            (item) =>
              item.runId === runId &&
              open(item) &&
              !isAppOwnedDelegationItem(item) &&
              // These wait on the user, not on the run.
              item.type !== "link_request" &&
              item.type !== "feedback_request" &&
              item.type !== "handoff_request" &&
              // The orchestrator queues a steer the provider never reported reading.
              !isUnreadSteer(item),
          )
          .map((item) => ({
            type: "turn-item.updated" as const,
            payload: cancelledItem(item, now),
          })),
        { type: "turn-item.updated", payload: lost },
        ...live.messages
          .filter((message) => message.runId === runId && message.streaming)
          .map((message) => ({
            type: "message.updated" as const,
            payload: { ...message, streaming: false, updatedAt: now },
          })),
        ...projection.providerTurns
          .filter((turn) => turn.runAttemptId === attempt.id && open(turn))
          .map((turn) => ({
            type: "provider-turn.updated" as const,
            payload: { ...turn, status: "cancelled" as const, completedAt: now },
          })),
        ...live.nodes
          .filter((node) => node.runId === runId && open(node) && !delegatedNodeIds.has(node.id))
          .map((node) => ({
            type: "node.updated" as const,
            payload: { ...node, status: "cancelled" as const, completedAt: now },
          })),
        {
          type: "run-attempt.updated",
          payload: { ...attempt, status: "cancelled", completedAt: now },
        },
        {
          type: "run.updated",
          payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
        },
      ] as const;
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const event of payloads) {
        events.push({
          ...event,
          id: yield* allocateEventId(),
          threadId,
          runId,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
        } satisfies OrchestrationV2DomainEvent);
      }
      // The run's own subagents ran in the closed CLI too, each in a child thread.
      const lostSubagents = live.subagents.filter(
        (subagent) =>
          subagent.runId === runId && subagent.origin === "provider_native" && open(subagent),
      );
      const childThreadIds = new Set(
        lostSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
      );
      const children = yield* Effect.forEach(childThreadIds, (childThreadId) =>
        projectionStore.getRuntimeRecoveryProjection(childThreadId),
      );
      events.push(
        ...(yield* RunExecutionService.cascadeTerminalizeRunOwnedSubagents({
          run,
          open: {
            subagents: new Map(lostSubagents.map((subagent) => [subagent.id, subagent])),
            turnItems: new Map(),
            childTurnItems: new Map(
              children.flatMap((child) => child.turnItems.map((item) => [item.id, item] as const)),
            ),
            nodes: new Map(
              children.flatMap((child) => child.nodes.map((node) => [node.id, node] as const)),
            ),
            linkedChildThreadIds: childThreadIds,
          },
          status: "cancelled",
          completedAt: now,
          allocateEventId,
        })),
      );
      for (const providerThread of live.providerThreads) {
        const hasBackgroundTasks = (providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
        if (providerThread.status !== "active" && !hasBackgroundTasks) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "provider-thread.updated",
          threadId,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...providerThread,
            status: providerThread.status === "active" ? "idle" : providerThread.status,
            pendingBackgroundTasks: [],
            updatedAt: now,
          },
        });
      }
      const commandId = CommandId.make(`command:keeper-reattach-write-off:${runId}`);
      yield* eventSink.writeIfRunCurrent({
        commandId,
        threadId,
        runId,
        activeAttemptId: attempt.id,
        expectedStatus: "running",
        events,
        effects: [
          {
            id: `effect:restart-continuation:${runId}`,
            commandId,
            threadId,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: runId,
              processLossCount: 0,
            },
          },
        ],
      });
    },
  );

  const startReattached = Effect.fn("orchestrationV2.providerTurnStart.reattach")(function* (
    input: KeeperReattachInput,
  ) {
    const { runId } = input;
    const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
    const run = projection.runs.find((candidate) => candidate.id === runId);
    const env = yield* HostProcess.Environment;
    const keeperThreads = yield* Effect.promise(() => listKeeperThreads({ env }));
    const keeperThread = keeperThreads?.get(input.threadId);
    // Settled meanwhile, or a reattach left from an earlier start: nobody takes the CLI up.
    if (run === undefined || run.status !== "running") {
      if (keeperThread?.handle === input.handle && !keeperThread.attached) {
        yield* Effect.promise(() => closeKeeperThread(input.handle, { env }));
      }
      return;
    }
    const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
    const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run.providerThreadId,
    );
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    const checkpointScope = projection.checkpointScopes.find(
      (candidate) => candidate.id === rootNode?.checkpointScopeId,
    );
    const providerTurn = projection.providerTurns.find(
      (candidate) => candidate.runAttemptId === attempt?.id && candidate.status === "running",
    );
    const abandon = (reason: string, cause?: unknown) =>
      Effect.fail(new KeeperReattachAbandoned({ reason, cause }));
    if (keeperThread === undefined || keeperThread.handle !== input.handle) {
      return yield* abandon("t3-keeper no longer holds its Claude process.");
    }
    // Attaching would fail once the turn is running again, with nothing left to close the CLI.
    if (keeperThread.lostLines) {
      return yield* abandon("t3-keeper had no room for all of its output.");
    }
    if (
      rootNode === undefined ||
      attempt === undefined ||
      providerThread === undefined ||
      providerThread.providerSessionId === null ||
      message === undefined ||
      checkpointScope === undefined ||
      providerTurn === undefined
    ) {
      return yield* abandon("the run is missing its execution projection state.");
    }
    const providerSessionId = providerThread.providerSessionId;
    const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
      thread: projection.thread,
      modelSelection: run.modelSelection,
    });
    const existingSessionProjection = projection.providerSessions.find(
      (candidate) => candidate.id === providerSessionId,
    );
    const sessionResult = yield* Effect.result(
      providerSessions.open({
        threadId: projection.thread.id,
        providerSessionId,
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        expectedDriver: providerThread.nativeThreadRef?.driver ?? providerThread.driver,
        ...(existingSessionProjection === undefined
          ? {}
          : { resumeFromSession: existingSessionProjection }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      }),
    );
    if (sessionResult._tag === "Failure") {
      return yield* abandon("its provider session failed to open.", sessionResult.failure);
    }
    const session = sessionResult.success;
    const resumed = yield* Effect.result(
      session.resumeThread({
        providerThread,
        threadId: projection.thread.id,
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        keptProcess: true,
      }),
    );
    if (resumed._tag === "Failure") {
      return yield* abandon("its provider thread failed to load.", resumed.failure);
    }
    const runControls = options.makeRunControls({
      threadId: projection.thread.id,
      runId: run.id,
      attemptId: attempt.id,
      providerThreadId: providerThread.id,
      runOrdinal: run.ordinal,
      worktreePath: projection.thread.worktreePath,
      inheritedBackgroundTurnItems: [],
    });
    // The run's own subagents go on in the kept CLI, so their child threads stay this run's, as
    // do those a new run would take over.
    const { subagents } = yield* projectionStore.getThreadRecords(
      projection.thread.id,
      ["subagents"],
      { subagentRunIds: [run.id] },
    );
    const runSubagents = subagents.filter((subagent) => subagent.origin === "provider_native");
    const relatedSubagents = [...runSubagents, ...projection.routableSubagents];
    return runExecution.startRootRun({
      commandId: CommandId.make(`command:effect:provider-turn.reattach:${run.id}`),
      relatedThreadIds: relatedSubagents.flatMap((subagent) =>
        subagent.childThreadId === null ? [] : [subagent.childThreadId],
      ),
      relatedProviderThreadIds: relatedSubagents.flatMap((subagent) =>
        subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
      ),
      reattachedSubagents: runSubagents,
      appThread: projection.thread,
      providerSessionId,
      session,
      run,
      rootNode,
      checkpointScope,
      providerThread,
      attempt,
      attemptId: attempt.id,
      // The run's baseline was captured when it first started.
      baseline: Effect.void,
      loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
      providerTurnOrdinal: providerTurn.ordinal,
      nativeThreadHasTurns: true,
      readLatestProviderTurnOrdinal: runControls.readLatestProviderTurnOrdinal,
      shouldStartProviderTurn: runControls.shouldStartProviderTurn,
      shouldFinalizeRun: runControls.shouldFinalizeRun,
      hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
      loadRunInterruptReason: runControls.loadRunInterruptReason,
      hasWorkspaceMoved: runControls.hasWorkspaceMoved,
      loadUnsettledWork: runControls.loadUnsettledWork,
      message: {
        messageId: message.id,
        text: projectComposerContextForProvider({
          text: message.text,
          records: message.context?.records ?? [],
        }),
        attachments: message.attachments,
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
      },
      modelSelection: run.modelSelection,
      runtimePolicy: resolvedRuntimePolicy,
      reattach: {
        handle: keeperThread.handle,
        after: keeperThread.after,
        turnItems: projection.turnItems,
        adapterState: input.adapterState,
      },
    });
  });

  return Effect.fn("ProviderTurnStartService.reattach")(
    function* (input: KeeperReattachInput) {
      // As in start: the lease covers the setup, and the turn runs after it is released.
      const { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
      const project =
        thread.worktreePath === null
          ? yield* projects
              .get(thread.projectId, { includeDeleted: true })
              .pipe(Effect.map(Option.getOrUndefined))
          : undefined;
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      const shared = project ? yield* options.sharedCheckoutRoots(project, []) : undefined;
      const resolvedCwd = cwd === undefined ? undefined : path.resolve(cwd);
      const providerTurn = yield* resolvedCwd === undefined
        ? startReattached(input)
        : withTurnStartReservation(
            fileSystem,
            path,
            resolvedCwd,
            withTurnStartLeases(shared?.roots ?? [resolvedCwd], startReattached(input)),
          );
      if (providerTurn !== undefined) yield* providerTurn;
    },
    (effect, input) =>
      effect.pipe(
        // Whatever failed, the run is written off as a restart would have.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => writeOffReattach(input, cause),
        ),
        Effect.mapError((cause) => options.startError(input.runId, cause)),
      ),
  );
});
