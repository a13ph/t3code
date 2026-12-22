import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  BACKGROUND_SUBAGENT_TASK_ID,
  fakeBackgroundSubagentClaudeCli,
  fakeClaudeCli,
  fakeSlowExitClaudeCli,
  fakeSubagentClaudeCli,
  firstKeeperAck,
  keeperAckedThrough,
  keeperDroppedLines,
  keeperSocket,
  keeperSocketWith,
  keeperTestModelSelection as modelSelection,
  makeKeeperTestAdapter,
  realQueryRunner,
  SLOW_COMMAND,
  SLOW_COMMAND_REPLY,
  SUBAGENT_PROMPT,
  SUBAGENT_RESULT,
  SUBAGENT_TASK_ID,
} from "./Adapters/ClaudeKeeper.testkit.ts";
import {
  detachKeeperChildren,
  keeperDetachedThreads,
  listKeeperThreads,
} from "./Adapters/ClaudeKeeperSpawn.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as KeeperReattachRecovery from "./KeeperReattachRecovery.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const threadId = ThreadId.make("thread:keeper-reattach");

const sqliteAt = (dbPath: string) =>
  SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

/**
 * The server's shutdown steps that read and write the database, after its sessions were released:
 * what `serverRuntimeStartup`'s finalizer runs.
 */
const layerShutdownRecovery = (databaseLayer: ReturnType<typeof sqliteAt>) => {
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(Layer.merge(databaseLayer, NodeCrypto.layer)));
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, databaseLayer, ThreadViewers.layer)),
  );
  return ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerStores,
        layerEventSink,
        IdAllocator.layer,
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }).pipe(Layer.orDie),
      ),
    ),
  );
};

/** What the servers of one test share: a workspace, a database and the CLI they spawn. */
const makeServers = Effect.fnUntraced(function* (
  name: string,
  fake: { readonly cli: string; readonly dir: string },
) {
  const cwd = yield* checkpointWorkspace(name);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-keeper-reattach-" });
  const databaseLayer = sqliteAt(path.join(stateDir, "state.sqlite"));
  return {
    cwd,
    server: (options: ProviderReplayHarness.ProviderReplayLayerOptions = {}) =>
      makeKeeperTestAdapter(fake.cli, fake.dir).pipe(
        Effect.map((adapter) =>
          ProviderReplayHarness.layerWithRegistry(
            { name, runtimePolicyOverride: { cwd } },
            ProviderAdapterRegistry.layerSingle(adapter),
            { databaseLayer, recoverOnStartup: true, ...options },
          ),
        ),
      ),
    layerShutdown: layerShutdownRecovery(databaseLayer),
  };
});

const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  });

const watchToolRunning = (nativeId: string) =>
  watch(
    (event) =>
      event.type === "turn-item.updated" &&
      event.payload.nativeItemRef?.nativeId === nativeId &&
      event.payload.status === "running",
  );

const watchRunCompleted = (runId: RunId) =>
  watch(
    (event) =>
      event.type === "run.updated" &&
      event.payload.id === runId &&
      event.payload.status === "completed",
  );

const createThread = (cwd: string) => ({
  type: "thread.create" as const,
  commandId: CommandId.make("create"),
  threadId,
  projectId: ProjectId.make("project:keeper-reattach"),
  title: "Keeper reattach",
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  branch: null,
  worktreePath: cwd,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const userMessage = (id: string, text: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(id),
  threadId,
  messageId: MessageId.make(id),
  text,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

/** The thread's CLI in the keeper. */
const keptCli = Effect.promise(() => listKeeperThreads({ env: process.env })).pipe(
  Effect.map((threads) => threads?.get(threadId)),
);

const shutDown = Effect.gen(function* () {
  const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
  yield* recovery.prepareForShutdown;
  yield* recovery.reconcile("shutdown");
});

/** Stores a Stop of the thread's run, as the orchestrator does before the interrupt is sent. */
const storeStop = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  yield* eventSink.write({
    events: [
      {
        id: EventId.make("event:keeper-reattach:stop"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:keeper-reattach:stop"),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1_000,
          status: "completed",
          title: "Stop",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "run_interrupt_request",
          message: "Stop",
        },
      },
    ],
  });
});

const effectsOf = (commandId: CommandId) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    return (yield* outbox.listByCommandId(commandId)).map((effect) => [
      effect.request.type,
      effect.status,
    ]);
  });

/** Why a reattach of the thread was given up, from the error it left in the run. */
const reattachFailures = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return (yield* orchestrator.getThreadProjection(threadId)).turnItems.flatMap((item) =>
    item.type === "error" ? [item.failure.message] : [],
  );
});

const reattachCommandId = KeeperReattachRecovery.keeperReattachCommandId;
const restartCommandId = (runId: RunId) => CommandId.make(`command:restart-prepare:${runId}`);
const writeOffCommandId = (runId: RunId) =>
  CommandId.make(`command:keeper-reattach-write-off:${runId}`);

/** A server whose turn is in its Bash call when a shutdown detaches the CLI. */
const interruptBashTurn = Effect.fnUntraced(function* (cwd: string) {
  const acked = yield* firstKeeperAck;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(createThread(cwd));
  const toolRunning = yield* watchToolRunning("toolu_1");
  yield* orchestrator.dispatch(userMessage("first", "Run the slow command."));
  yield* Fiber.join(toolRunning);
  yield* acked;
  // SIGTERM: the keeper children are detached before anything closes.
  assert.equal(detachKeeperChildren(), 1);
  return (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
});

const layerRunner = Layer.mergeAll(
  realQueryRunner,
  IdAllocator.layer,
  McpProviderSessions.layer,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "T3 restart during a Claude turn",
  () => {
    // A detached CLI whose thread got no reattach record (a pending approval, a turn state that
    // could not be recorded) would otherwise work on unseen until its turn ends.
    it("closes the detached CLIs no reattach was recorded for", async () => {
      const closed: Array<string> = [];
      const result = await KeeperReattachRecovery.closeUnrecordedKeeperThreads(
        new Map([
          ["thread:recorded", { handle: "h-recorded" }],
          ["thread:no-state", { handle: "h-no-state" }],
          ["thread:approval", { handle: "h-approval" }],
        ]),
        new Set(["thread:recorded"]),
        async (handle) => {
          closed.push(handle);
          return true;
        },
      );
      assert.deepEqual([...result].sort(), ["h-approval", "h-no-state"]);
      assert.deepEqual(closed.sort(), ["h-approval", "h-no-state"]);
    });

    it.effect("lands the turn's later output in the same run after the restart", () =>
      Effect.gen(function* () {
        yield* keeperSocket;
        const fake = yield* fakeClaudeCli;
        const servers = yield* makeServers("keeper-reattach", fake);
        const runId = yield* interruptBashTurn(servers.cwd).pipe(
          Effect.provide(yield* servers.server()),
          Effect.scoped,
        );

        yield* Effect.gen(function* () {
          yield* shutDown;
          const projection = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
            threadId,
          );
          assert.equal(projection.runs[0]?.status, "running");
          assert.deepEqual(
            projection.providerSessions.map((session) => session.status),
            ["ready"],
          );
          assert.deepEqual(yield* effectsOf(reattachCommandId(runId)), [
            ["provider-turn.reattach", "pending"],
          ]);
          assert.deepEqual(yield* effectsOf(restartCommandId(runId)), []);
        }).pipe(Effect.provide(servers.layerShutdown), Effect.scoped);

        // The server after it: recovery leaves the run to the reattach, the worker attaches, and
        // the Bash call finishes.
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const settled = yield* watchRunCompleted(runId);
          yield* worker.drain();
          assert.deepEqual(yield* reattachFailures, []);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
            ["running"],
          );
          fake.release();
          yield* Fiber.join(settled);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.id, run.status]),
            [[runId, "completed"]],
          );
          const tool = projection.turnItems.find(
            (item) => item.nativeItemRef?.nativeId === "toolu_1",
          );
          assert.equal(tool?.runId, runId);
          assert.equal(tool?.status, "completed");
          assert.equal(tool?.type === "command_execution" ? tool.input : undefined, SLOW_COMMAND);
          assert.deepEqual(
            projection.turnItems.flatMap((item) =>
              item.type === "assistant_message" && item.runId === runId ? [item.text] : [],
            ),
            [SLOW_COMMAND_REPLY],
          );
          assert.isTrue(projection.checkpoints.some((checkpoint) => checkpoint.runId === runId));
        }).pipe(Effect.provide(yield* servers.server()), Effect.scoped);
      }).pipe(Effect.provide(layerRunner)),
    );

    // A reattach that fails must not leave the run running with nothing to end it, nor the CLI
    // working beside the run's continuation.
    it.effect("cancels and continues a run whose reattach fails", () =>
      Effect.gen(function* () {
        yield* keeperSocket;
        const servers = yield* makeServers("keeper-reattach-write-off", yield* fakeClaudeCli);
        const runId = yield* interruptBashTurn(servers.cwd).pipe(
          Effect.provide(yield* servers.server()),
          Effect.scoped,
        );

        // The recorded turn state is replaced by one the adapter cannot read.
        yield* Effect.gen(function* () {
          yield* shutDown;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const [recorded] = yield* outbox.listByCommandId(reattachCommandId(runId));
          assert.isDefined(recorded);
          assert.isDefined(yield* keptCli);
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-turn.reattach"],
            reason: "Replaced by the test.",
          });
          yield* outbox.enqueue([
            {
              id: `${recorded.id}:unreadable`,
              commandId: recorded.commandId,
              threadId,
              request: {
                type: "provider-turn.reattach",
                runId,
                handle: (yield* keptCli)!.handle,
                adapterState: null,
              },
            },
          ]);
        }).pipe(Effect.provide(servers.layerShutdown), Effect.scoped);

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.id, run.status]),
            [[runId, "cancelled"]],
          );
          assert.equal(
            projection.turnItems.find((item) => item.nativeItemRef?.nativeId === "toolu_1")?.status,
            "cancelled",
          );
          assert.deepEqual(
            projection.turnItems.flatMap((item) =>
              item.type === "error" ? [[item.title, item.runId]] : [],
            ),
            [["Turn lost in a server restart", runId]],
          );
          assert.isUndefined(yield* keptCli);
        }).pipe(
          Effect.provide(
            yield* servers.server({
              runEffectWorker: false,
              continueThreadsAfterServerUpdate: false,
            }),
          ),
          Effect.scoped,
        );

        assert.deepEqual(
          (yield* effectsOf(writeOffCommandId(runId)).pipe(
            Effect.provide(servers.layerShutdown),
            Effect.scoped,
          )).map(([type]) => type),
          ["provider-runtime.continue"],
        );
      }).pipe(Effect.provide(layerRunner)),
    );

    // Stop is stored before Claude gets the interrupt, and the restart cancels that interrupt. A
    // reattached turn would work on as if nobody had pressed it.
    it.effect.each([{ stored: "before the shutdown" }, { stored: "before the start" }] as const)(
      "ends a turn whose Stop was stored $stored instead of reattaching it",
      ({ stored }) =>
        Effect.gen(function* () {
          yield* keeperSocket;
          const servers = yield* makeServers("keeper-reattach-stop", yield* fakeClaudeCli);
          const runId = yield* interruptBashTurn(servers.cwd).pipe(
            Effect.provide(yield* servers.server()),
            Effect.scoped,
          );

          yield* Effect.gen(function* () {
            if (stored === "before the shutdown") yield* storeStop;
            yield* shutDown;
            if (stored === "before the start") {
              assert.isDefined(yield* keptCli);
              yield* storeStop;
            } else {
              assert.deepEqual(yield* effectsOf(reattachCommandId(runId)), []);
              assert.isUndefined(yield* keptCli);
              // With turn state its wakeups would be left to the CLI that was just closed.
              assert.isNull(keeperDetachedThreads().get(threadId)?.adapterState);
            }
          }).pipe(Effect.provide(servers.layerShutdown), Effect.scoped);

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();
            const projection = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              projection.runs.map((run) => run.id),
              [runId],
            );
            assert.notEqual(projection.runs[0]?.status, "running");
            assert.isUndefined(yield* keptCli);
          }).pipe(Effect.provide(yield* servers.server()), Effect.scoped);
        }).pipe(Effect.provide(layerRunner)),
    );

    // The sessions are released after `prepareForShutdown`, inside the few seconds a shutdown has.
    it.effect("does not hold up the shutdown for a CLI that is slow to exit", () =>
      Effect.gen(function* () {
        yield* keeperSocketWith({ eofGraceMs: 10_000 });
        const fake = yield* fakeSlowExitClaudeCli;
        const servers = yield* makeServers("keeper-reattach-slow-exit", fake);
        yield* interruptBashTurn(servers.cwd).pipe(
          Effect.provide(yield* servers.server()),
          Effect.scoped,
        );
        yield* Effect.gen(function* () {
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* storeStop;
          yield* recovery.prepareForShutdown;
          assert.isDefined(yield* keptCli);
          fake.release();
          yield* recovery.reconcile("shutdown");
          assert.isUndefined(yield* keptCli);
        }).pipe(Effect.provide(servers.layerShutdown), Effect.scoped);
      }).pipe(Effect.provide(layerRunner)),
    );

    // The keeper holds a limited amount of output. Attaching past a dropped line fails the turn and
    // would leave its CLI at work beside the next one.
    it.effect("closes a CLI whose unread output the keeper dropped", () =>
      Effect.gen(function* () {
        yield* keeperSocketWith({ maxStdoutBytes: 1 });
        const fake = yield* fakeClaudeCli;
        const servers = yield* makeServers("keeper-reattach-lost-lines", fake);
        const runId = yield* interruptBashTurn(servers.cwd).pipe(
          Effect.provide(yield* servers.server()),
          Effect.scoped,
        );
        fake.release();
        yield* keeperDroppedLines(threadId);
        yield* shutDown.pipe(Effect.provide(servers.layerShutdown), Effect.scoped);

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.id, run.status]),
            [[runId, "cancelled"]],
          );
          assert.deepEqual(
            projection.turnItems.flatMap((item) => (item.type === "error" ? [item.title] : [])),
            ["Turn lost in a server restart"],
          );
          assert.isUndefined(yield* keptCli);
        }).pipe(
          Effect.provide(
            yield* servers.server({
              runEffectWorker: false,
              continueThreadsAfterServerUpdate: false,
            }),
          ),
          Effect.scoped,
        );
      }).pipe(Effect.provide(layerRunner)),
    );

    // The subagent goes on in the kept CLI: its later frames, its result and the turn's result land
    // in the same run and on the same subagent.
    it.effect("lands a running subagent's later output in the same run after the restart", () =>
      Effect.gen(function* () {
        yield* keeperSocket;
        const fake = yield* fakeSubagentClaudeCli;
        const servers = yield* makeServers("keeper-reattach-subagent", fake);
        const subagentOf = (projection: {
          readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
        }) =>
          projection.subagents.filter(
            (subagent) => subagent.nativeTaskRef?.nativeId === SUBAGENT_TASK_ID,
          );

        // The server before the restart: the subagent is in its Bash call.
        const runId = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch(createThread(servers.cwd));
          const toolRunning = yield* watchToolRunning("toolu_sub_bash");
          yield* orchestrator.dispatch(
            userMessage("first", "Have a subagent run the slow command."),
          );
          yield* Fiber.join(toolRunning);
          // Every line so far handled and acknowledged: the next server gets no replay of
          // task_started, only what comes after.
          yield* keeperAckedThrough(threadId);
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            subagentOf(before).map((subagent) => subagent.status),
            ["running"],
          );
          assert.equal(detachKeeperChildren(), 1);
          return before.runs[0]!.id;
        }).pipe(Effect.provide(yield* servers.server()), Effect.scoped);

        yield* Effect.gen(function* () {
          yield* shutDown;
          const projection = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
            threadId,
          );
          assert.equal(projection.runs[0]?.status, "running");
          assert.deepEqual(
            subagentOf(projection).map((subagent) => subagent.status),
            ["running"],
          );
          assert.deepEqual(yield* effectsOf(reattachCommandId(runId)), [
            ["provider-turn.reattach", "pending"],
          ]);
          assert.isDefined(yield* keptCli);
        }).pipe(Effect.provide(servers.layerShutdown), Effect.scoped);

        // The server after it: the subagent's Bash call, the subagent and the turn finish in the
        // same run.
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const settled = yield* watchRunCompleted(runId);
          yield* worker.drain();
          assert.deepEqual(yield* reattachFailures, []);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
            ["running"],
          );
          fake.release();
          yield* Fiber.join(settled);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.id, run.status]),
            [[runId, "completed"]],
          );
          const subagents = subagentOf(projection);
          assert.deepEqual(
            subagents.map((subagent) => [subagent.runId, subagent.status]),
            [[runId, "completed"]],
          );
          assert.isFalse(projection.subagents.some((subagent) => subagent.status === "cancelled"));
          assert.deepEqual(
            projection.turnItems.flatMap((item) =>
              item.type === "subagent" ? [[item.runId, item.status]] : [],
            ),
            [[runId, "completed"]],
          );
          const child = yield* orchestrator.getThreadProjection(subagents[0]!.childThreadId!);
          // The subagent's open call and its prompt are the ones from before the restart, not
          // rebuilt from the frames after it.
          assert.deepEqual(
            [...child.turnItems, ...projection.turnItems].flatMap((item) =>
              item.nativeItemRef?.nativeId === "toolu_sub_bash"
                ? [
                    [
                      item.type,
                      item.status,
                      item.type === "command_execution" ? item.input : undefined,
                    ],
                  ]
                : [],
            ),
            [["command_execution", "completed", SLOW_COMMAND]],
          );
          assert.equal(subagents[0]!.prompt, SUBAGENT_PROMPT);
          assert.isTrue(
            child.turnItems.some(
              (item) => item.type === "user_message" && item.text === SUBAGENT_PROMPT,
            ),
          );
          assert.isTrue(
            child.turnItems.some(
              (item) => item.type === "assistant_message" && item.text === SUBAGENT_RESULT,
            ),
          );
          assert.deepEqual(
            projection.turnItems.flatMap((item) =>
              item.type === "assistant_message" && item.runId === runId ? [item.text] : [],
            ),
            [SLOW_COMMAND_REPLY],
          );
          assert.isDefined(yield* keptCli);
        }).pipe(Effect.provide(yield* servers.server()), Effect.scoped);

        // The run was neither written off nor continued.
        yield* Effect.gen(function* () {
          assert.deepEqual(yield* effectsOf(writeOffCommandId(runId)), []);
          assert.deepEqual(yield* effectsOf(restartCommandId(runId)), []);
          assert.deepEqual(yield* effectsOf(reattachCommandId(runId)), [
            ["provider-turn.reattach", "succeeded"],
          ]);
        }).pipe(Effect.provide(servers.layerShutdown), Effect.scoped);
      }).pipe(Effect.provide(layerRunner)),
    );

    // A background subagent an earlier run left running belongs to no run a reattach can carry: its
    // events would be dropped and its row would run forever. The restart then ends the subagent
    // and the turn as without t3-keeper.
    it.effect("records no reattach while an earlier run's background subagent runs", () =>
      Effect.gen(function* () {
        yield* keeperSocket;
        const fake = yield* fakeBackgroundSubagentClaudeCli;
        const servers = yield* makeServers("keeper-reattach-background", fake);
        const background = (projection: {
          readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
        }) =>
          projection.subagents.filter(
            (subagent) => subagent.nativeTaskRef?.nativeId === BACKGROUND_SUBAGENT_TASK_ID,
          );

        // The server before the restart: the first run settled with its background subagent
        // running, the second is in its Bash call.
        const { firstRunId, secondRunId } = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch(createThread(servers.cwd));
          const firstSettled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              (event.payload.status === "waiting" || event.payload.status === "completed"),
          );
          yield* orchestrator.dispatch(userMessage("first", "Start the background work."));
          yield* Fiber.join(firstSettled);
          const toolRunning = yield* watchToolRunning("toolu_1");
          yield* orchestrator.dispatch(userMessage("second", "Run the slow command."));
          yield* Fiber.join(toolRunning);
          yield* keeperAckedThrough(threadId);
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            background(before).map((subagent) => subagent.status),
            ["running"],
          );
          const [first, second] = before.runs;
          assert.notEqual(first?.status, "running");
          assert.equal(second?.status, "running");
          assert.notEqual(background(before)[0]?.runId, second?.id);
          assert.equal(detachKeeperChildren(), 1);
          return { firstRunId: first!.id, secondRunId: second!.id };
        }).pipe(Effect.provide(yield* servers.server()), Effect.scoped);

        yield* Effect.gen(function* () {
          yield* shutDown;
          assert.deepEqual(yield* effectsOf(reattachCommandId(secondRunId)), []);
          assert.isUndefined(yield* keptCli);
        }).pipe(Effect.provide(servers.layerShutdown), Effect.scoped);

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const status = (runId: RunId) => projection.runs.find((run) => run.id === runId)?.status;
          assert.notEqual(status(firstRunId), "running");
          assert.notEqual(status(secondRunId), "running");
          assert.deepEqual(
            background(projection).filter((subagent) =>
              isOrchestrationV2WorkActive(subagent.status),
            ),
            [],
          );
          fake.release();
        }).pipe(Effect.provide(yield* servers.server()), Effect.scoped);
      }).pipe(Effect.provide(layerRunner)),
    );
  },
);
