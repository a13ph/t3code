import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  MessageId,
  OrchestrationV2AppThread,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Subagent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type {
  ActiveClaudeSubagent,
  ActiveClaudeToolCall,
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
  PendingClaudeSubagentLaunch,
} from "./ClaudeAdapter.ts";
import type { ClaudeWakeTracker } from "../ClaudeWakeParking.ts";
import { CLAUDE_PROVIDER } from "./ClaudeAdapterSupport.ts";
import { registerKeeperTurnState, unregisterKeeperTurnState } from "./ClaudeKeeperSpawn.ts";

/** What the adapter derives from a tool call's name and its raw input. */
type ToolCallFields = (
  toolName: string,
  input: unknown,
) => Pick<ActiveClaudeToolCall, "toolName" | "classification" | "input">;

type ActiveClaudeSteer =
  ActiveClaudeTurnContext["pendingSteers"] extends Map<string, infer Steer> ? Steer : never;

// A subagent registry entry (ActiveClaudeSubagent) of a CLI a shutdown left
// in t3-keeper, by its task id.
const ClaudeKeeperSubagent = Schema.Struct({
  taskId: Schema.String,
  task: OrchestrationV2Subagent,
  nativeTaskType: Schema.optional(Schema.String),
  confirmedOutcome: Schema.optional(
    Schema.Struct({
      status: Schema.Literals(["completed", "failed", "cancelled"]),
      completedAt: Schema.DateTimeUtc,
      result: Schema.NullOr(Schema.String),
    }),
  ),
  rootNodeId: Schema.String,
  childThreadId: Schema.String,
  childThread: Schema.NullOr(OrchestrationV2AppThread),
  childRootNodeId: Schema.String,
  turnItemId: Schema.String,
  turnItemOrdinal: Schema.Number,
  // Absent in a state recorded by an older server; the reattached turn stands in for it.
  providerTurnId: Schema.optional(Schema.String),
  runToolUseId: Schema.NullOr(Schema.String),
  effort: Schema.optional(Schema.String),
  nextChildItemOrdinal: Schema.Number,
  resultNativeItemId: Schema.String,
  resultItemOrdinal: Schema.NullOr(Schema.Number),
  lastAssistantText: Schema.NullOr(Schema.String),
  lastAssistantMessageId: Schema.NullOr(Schema.String),
});

// An open tool call of a subagent (ActiveClaudeToolCall with no run).
const ClaudeKeeperToolCall = Schema.Struct({
  nativeItemId: Schema.String,
  toolName: Schema.String,
  input: Schema.Unknown,
  threadId: Schema.String,
  rootNodeId: Schema.String,
  parentNodeId: Schema.String,
  ordinal: Schema.Number,
  startedAt: Schema.DateTimeUtc,
  presentation: Schema.optional(Schema.Unknown),
});

const StringPairs = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));

// What the adapter knew of the subagents a kept CLI runs: the session registry and its tool-use
// index, the turn's index into it, the subagents' open tool calls, launches not yet started and
// the turn's item ordinals. With it, the frames the subagents send after the restart land on the
// same cards, threads and items.
const ClaudeKeeperSubagentState = Schema.Struct({
  subagents: Schema.Array(ClaudeKeeperSubagent),
  taskIdsByToolUseId: StringPairs,
  turnTaskIds: Schema.Array(Schema.String),
  turnTaskIdsByToolUseId: StringPairs,
  toolCalls: Schema.Array(ClaudeKeeperToolCall),
  pendingLaunches: Schema.Array(
    Schema.Tuple([
      Schema.String,
      Schema.Struct({
        model: Schema.optional(Schema.String),
        effort: Schema.optional(Schema.String),
        ownerToolUseId: Schema.optional(Schema.String),
      }),
    ]),
  ),
  itemOrdinals: Schema.Array(Schema.Tuple([Schema.String, Schema.Number])),
});
type ClaudeKeeperSubagentState = typeof ClaudeKeeperSubagentState.Type;

// What a reattached turn needs of the turn a shutdown left in t3-keeper, such as the prompt echo
// that tells its own result from a wake turn's. The outbox stores it as JSON. An older server may
// have written it, so every field added later is optional.
const ClaudeKeeperTurnState = Schema.Struct({
  providerTurnId: Schema.String,
  promptUuid: Schema.NullOr(Schema.String),
  promptEcho: Schema.Literals(["pending", "confirmed"]),
  promptStarted: Schema.Boolean,
  promptEchoMode: Schema.Literals(["unknown", "acknowledged", "early", "result_only"]),
  subagents: Schema.optional(ClaudeKeeperSubagentState),
  steerUuids: Schema.optional(Schema.Array(Schema.String)),
  // Steers the CLI has and Claude has not read, and the completed result held back for them.
  pendingSteers: Schema.optional(
    Schema.Array(
      Schema.Struct({
        uuid: Schema.String,
        messageId: MessageId,
        text: Schema.String,
        requeuedIfUnread: Schema.Boolean,
        direct: Schema.Boolean,
      }),
    ),
  ),
  heldResult: Schema.optional(Schema.Unknown),
  toolUseBatches: Schema.optional(StringPairs),
  streamedToolUseIds: Schema.optional(Schema.Array(Schema.String)),
  // Work Claude runs beside the turn. Forgetting it would let an idle release end it.
  backgroundWork: Schema.optional(
    Schema.Struct({
      tasks: Schema.Array(OrchestrationV2PendingBackgroundTask),
      awaitedTaskIds: Schema.Array(Schema.String),
      scheduledWakeup: Schema.optional(Schema.Number),
      wakeReplay: Schema.optional(
        Schema.Struct({
          settled: Schema.Array(Schema.String),
          commands: Schema.Array(Schema.String),
          active: Schema.optionalKey(Schema.NullOr(Schema.String)),
          calls: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              prompt: Schema.optionalKey(Schema.String),
              stop: Schema.Boolean,
            }),
          ),
          jobs: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                kind: Schema.Literal("cron"),
                jobId: Schema.String,
                cron: Schema.String,
                prompt: Schema.String,
                recurring: Schema.Boolean,
                createdAtMs: Schema.Number,
                dueAtMs: Schema.NullOr(Schema.Number),
                firing: Schema.optionalKey(Schema.Literal(true)),
              }),
            ),
          ),
          cronCalls: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                id: Schema.String,
                name: Schema.String,
                input: Schema.Struct({
                  id: Schema.optionalKey(Schema.String),
                  cron: Schema.optionalKey(Schema.String),
                  prompt: Schema.optionalKey(Schema.String),
                  recurring: Schema.optionalKey(Schema.Boolean),
                  durable: Schema.optionalKey(Schema.Boolean),
                }),
              }),
            ),
          ),
          lastCall: Schema.NullOr(Schema.Number),
        }),
      ),
      pendingWakeup: Schema.optional(
        Schema.Struct({
          kind: Schema.Literal("wakeup"),
          toolUseId: Schema.String,
          dueAtMs: Schema.Number,
          prompt: Schema.String,
          firing: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
      lastWakeupCallAtMs: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
  // The marker and the scope of the CLI, which the next server cleans up after it.
  cli: Schema.optional(
    Schema.Struct({ cliId: Schema.String, unit: Schema.optional(Schema.String) }),
  ),
});
type ClaudeKeeperTurnState = typeof ClaudeKeeperTurnState.Type;
const ClaudeKeeperTurnStateJson = Schema.toCodecJson(ClaudeKeeperTurnState);
const decodeClaudeKeeperTurnState = Schema.decodeUnknownOption(ClaudeKeeperTurnStateJson);
const encodeClaudeKeeperTurnState = Schema.encodeSync(ClaudeKeeperTurnStateJson);

// The tool name and input a reattached turn's open tool call is rebuilt from. A command item keeps
// only its command text, a file change only its path, so those get the usual tool of that kind.
function reattachedClaudeToolCall(
  item: OrchestrationV2TurnItem,
): { readonly toolName: string; readonly input: unknown } | undefined {
  switch (item.type) {
    case "command_execution":
      return { toolName: "Bash", input: { command: item.input } };
    case "dynamic_tool":
      return item.toolName === null ? undefined : { toolName: item.toolName, input: item.input };
    case "file_change":
      return {
        toolName: "Edit",
        input: { file_path: item.fileName },
      };
    case "web_search":
      return {
        toolName: "WebSearch",
        input: { query: item.patterns?.[0] ?? "" },
      };
    default:
      return undefined;
  }
}

/**
 * What a reattached turn starts from: the ordinals its items already hold, so new items take free
 * ones, and its open root tool calls, so a result that arrives after the restart completes the
 * item it belongs to.
 */
function reattachedClaudeTurnSeed(input: {
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  /** Calls whose input was still streaming; the finished message fills it in. */
  readonly streamedToolUseIds: ReadonlyArray<string>;
  readonly toolCallFields: ToolCallFields;
}) {
  const { turnInput } = input;
  const items = (turnInput.reattach?.turnItems ?? []).filter(
    (item) =>
      item.runId === turnInput.runId &&
      item.providerTurnId === input.providerTurnId &&
      item.nativeItemRef?.nativeId != null,
  );
  const itemOrdinals = new Map<string, number>();
  const toolCalls = new Map<string, ActiveClaudeToolCall>();
  let startedAt: DateTime.Utc | undefined;
  for (const item of items) {
    const nativeItemId = item.nativeItemRef?.nativeId;
    if (nativeItemId == null) continue;
    itemOrdinals.set(nativeItemId, item.ordinal);
    if (
      item.startedAt !== null &&
      (startedAt === undefined || DateTime.isLessThan(item.startedAt, startedAt))
    ) {
      startedAt = item.startedAt;
    }
    if (item.status !== "running" || item.startedAt === null) continue;
    const call = reattachedClaudeToolCall(item);
    if (call === undefined) continue;
    toolCalls.set(nativeItemId, {
      nativeItemId,
      ...input.toolCallFields(call.toolName, call.input),
      threadId: turnInput.threadId,
      runId: turnInput.runId,
      rootNodeId: turnInput.rootNodeId,
      parentNodeId: turnInput.rootNodeId,
      ordinal: item.ordinal,
      startedAt: item.startedAt,
      ...(input.streamedToolUseIds.includes(nativeItemId) ? { streamed: true } : {}),
    });
  }
  return { itemOrdinals, toolCalls, startedAt };
}

/**
 * A turn whose CLI outlived a restart in t3-keeper: the previous server offered its prompt, and its
 * output so far is in the run's turn items. Undefined for any other turn. Untraced: part of the
 * adapter's startTurn span.
 */
export const reattachedClaudeTurn = Effect.fnUntraced(function* (input: {
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly toolCallFields: ToolCallFields;
}) {
  const { turnInput, providerTurnId, toolCallFields } = input;
  if (turnInput.reattach === undefined) return undefined;
  const state = Option.getOrUndefined(decodeClaudeKeeperTurnState(turnInput.reattach.adapterState));
  if (state === undefined || state.providerTurnId !== providerTurnId) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Claude provider turn ${providerTurnId} has no recorded state to reattach to.`,
    });
  }
  const seed = reattachedClaudeTurnSeed({
    turnInput,
    providerTurnId,
    streamedToolUseIds: state.streamedToolUseIds ?? [],
    toolCallFields,
  });
  return {
    state,
    startedAt: seed.startedAt,
    /** The fields of the turn's context that go on from the previous server's. */
    contextFields: (steer: Pick<ActiveClaudeSteer, "liveQuery" | "pdfReservation">) => ({
      itemOrdinals: new Map([...(state.subagents?.itemOrdinals ?? []), ...seed.itemOrdinals]),
      toolCalls: seed.toolCalls,
      promptUuid: state.promptUuid,
      promptEcho: state.promptEcho,
      promptStarted: state.promptStarted,
      pendingSteers: new Map(
        (state.pendingSteers ?? []).map(({ uuid, ...recorded }) => [
          uuid,
          {
            ...recorded,
            ...steer,
            appContextOffered: undefined,
            appContextBefore: undefined,
            written: () => true,
          },
        ]),
      ),
      steerUuids: new Set(state.steerUuids),
      unresolvedToolUseBatches: new Map(state.toolUseBatches),
      heldResult: state.heldResult as SDKResultMessage | undefined,
    }),
  };
});

/** Saves and restores what a session knows of the subagents its CLI runs. */
export function makeClaudeKeeperSubagents(session: {
  readonly subagentsByTaskId: Ref.Ref<Map<string, ActiveClaudeSubagent>>;
  readonly taskIdsByToolUseId: Ref.Ref<Map<string, string>>;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly pendingLaunches: Map<string, PendingClaudeSubagentLaunch>;
  readonly toolCallFields: ToolCallFields;
}) {
  // The subagent state a shutdown hands over with a turn whose CLI it leaves in t3-keeper.
  // Read synchronously in the shutdown's signal handler.
  const read = (turn: ActiveClaudeTurnContext): ClaudeKeeperSubagentState => {
    const registry = Ref.getUnsafe(session.subagentsByTaskId);
    const taskIdOf = (subagent: ActiveClaudeSubagent) => {
      for (const [taskId, registered] of registry) {
        if (registered === subagent) return taskId;
      }
      return subagent.task.nativeTaskRef?.nativeId;
    };
    return {
      subagents: [...registry].map(([taskId, subagent]) => ({
        taskId,
        task: subagent.task,
        ...(subagent.nativeTaskType === undefined
          ? {}
          : { nativeTaskType: subagent.nativeTaskType }),
        ...(subagent.confirmedOutcome === undefined
          ? {}
          : { confirmedOutcome: subagent.confirmedOutcome }),
        rootNodeId: subagent.rootNodeId,
        childThreadId: subagent.childThreadId,
        childThread: subagent.childThread,
        childRootNodeId: subagent.childRootNodeId,
        turnItemId: subagent.turnItemId,
        turnItemOrdinal: subagent.turnItemOrdinal,
        providerTurnId: subagent.providerTurnId,
        runToolUseId: subagent.runToolUseId,
        ...(subagent.effort === undefined ? {} : { effort: subagent.effort }),
        nextChildItemOrdinal: subagent.nextChildItemOrdinal,
        resultNativeItemId: subagent.resultNativeItemId,
        resultItemOrdinal: subagent.resultItemOrdinal,
        lastAssistantText: subagent.lastAssistantText,
        lastAssistantMessageId: subagent.lastAssistantMessageId,
      })),
      taskIdsByToolUseId: [...Ref.getUnsafe(session.taskIdsByToolUseId)],
      turnTaskIds: [...turn.subagentsByTaskId.keys()],
      turnTaskIdsByToolUseId: [...turn.subagentsByToolUseId].flatMap(([toolUseId, subagent]) => {
        const taskId = taskIdOf(subagent);
        return taskId == null ? [] : [[toolUseId, taskId] as const];
      }),
      toolCalls: [...session.toolCalls.values()].map((call) => ({
        nativeItemId: call.nativeItemId,
        toolName: call.toolName,
        input: call.input.value,
        threadId: call.threadId,
        rootNodeId: call.rootNodeId,
        parentNodeId: call.parentNodeId,
        ordinal: call.ordinal,
        startedAt: call.startedAt,
        ...(call.presentation === undefined ? {} : { presentation: call.presentation }),
      })),
      pendingLaunches: [...session.pendingLaunches],
      itemOrdinals: [...turn.itemOrdinals],
    };
  };

  // Puts back what `read` saved, into the session registry and the reattached turn. Each task gets
  // one entry object, which the turn's index shares, as when the subagent registered.
  const restore = Effect.fnUntraced(function* (
    turn: ActiveClaudeTurnContext,
    state: ClaudeKeeperSubagentState,
  ) {
    const byTaskId = new Map<string, ActiveClaudeSubagent>(
      state.subagents.map((entry) => [
        entry.taskId,
        {
          task: entry.task,
          nativeTaskType: entry.nativeTaskType,
          confirmedOutcome: entry.confirmedOutcome,
          rootNodeId: entry.rootNodeId as OrchestrationV2ExecutionNode["id"],
          childThreadId: entry.childThreadId as ThreadId,
          childThread: entry.childThread,
          childRootNodeId: entry.childRootNodeId as OrchestrationV2ExecutionNode["id"],
          turnItemId: entry.turnItemId as OrchestrationV2TurnItem["id"],
          turnItemOrdinal: entry.turnItemOrdinal,
          providerTurnId:
            (entry.providerTurnId as OrchestrationV2ProviderTurn["id"] | undefined) ??
            turn.providerTurnId,
          runToolUseId: entry.runToolUseId,
          effort: entry.effort,
          nextChildItemOrdinal: entry.nextChildItemOrdinal,
          resultNativeItemId: entry.resultNativeItemId,
          resultItemOrdinal: entry.resultItemOrdinal,
          lastAssistantText: entry.lastAssistantText,
          lastAssistantMessageId: entry.lastAssistantMessageId,
        },
      ]),
    );
    yield* Ref.update(session.subagentsByTaskId, (current) => new Map([...current, ...byTaskId]));
    yield* Ref.update(
      session.taskIdsByToolUseId,
      (current) => new Map([...current, ...state.taskIdsByToolUseId]),
    );
    for (const call of state.toolCalls) {
      session.toolCalls.set(call.nativeItemId, {
        nativeItemId: call.nativeItemId,
        ...session.toolCallFields(call.toolName, call.input),
        threadId: call.threadId as ThreadId,
        runId: null,
        rootNodeId: call.rootNodeId as OrchestrationV2ExecutionNode["id"],
        parentNodeId: call.parentNodeId as OrchestrationV2ExecutionNode["id"],
        ordinal: call.ordinal,
        startedAt: call.startedAt,
        ...(call.presentation === undefined
          ? {}
          : {
              presentation: call.presentation as NonNullable<ActiveClaudeToolCall["presentation"]>,
            }),
      });
    }
    for (const [toolUseId, launch] of state.pendingLaunches) {
      session.pendingLaunches.set(toolUseId, {
        ...(launch.model === undefined ? {} : { model: launch.model }),
        ...(launch.effort === undefined ? {} : { effort: launch.effort }),
        ...(launch.ownerToolUseId === undefined ? {} : { ownerToolUseId: launch.ownerToolUseId }),
      });
    }
    for (const taskId of state.turnTaskIds) {
      const subagent = byTaskId.get(taskId);
      if (subagent !== undefined) turn.subagentsByTaskId.set(taskId, subagent);
    }
    for (const [toolUseId, taskId] of state.turnTaskIdsByToolUseId) {
      const subagent = byTaskId.get(taskId);
      if (subagent !== undefined) turn.subagentsByToolUseId.set(toolUseId, subagent);
    }
  });

  return { read, restore };
}

/**
 * Hands t3-keeper the reader of a CLI's turn state, and returns what withdraws it. Read when a
 * shutdown leaves the CLI in the keeper: what the next server needs to go on with the turn, and to
 * tell its result from another turn's.
 */
export const registerClaudeKeeperTurn = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly query: ClaudeLiveQueryContext;
  readonly activeTurn: Ref.Ref<ActiveClaudeTurnContext | null>;
  readonly queryContext: Ref.Ref<ClaudeLiveQueryContext | null>;
  readonly subagents: Pick<ReturnType<typeof makeClaudeKeeperSubagents>, "read">;
  readonly scheduledWakeups: ReadonlyMap<string, number>;
  readonly trackerFor: (nativeThreadId: string) => ClaudeWakeTracker;
  readonly pendingBackgroundTasks: Ref.Ref<
    Map<string, Map<string, OrchestrationV2PendingBackgroundTask>>
  >;
  readonly awaitedBackgroundTasks: Ref.Ref<Map<string, Set<string>>>;
}) {
  const { query } = input;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const readKeeperTurnState = () => {
    const turn = Ref.getUnsafe(input.activeTurn);
    if (turn === null || Ref.getUnsafe(input.queryContext) !== query) return null;
    const scheduledWakeup = input.scheduledWakeups.get(query.nativeThreadId);
    const tracker = input.trackerFor(query.nativeThreadId);
    const pendingWakeup = tracker.wakes().find((wake) => wake.kind === "wakeup");
    try {
      return encodeClaudeKeeperTurnState({
        providerTurnId: turn.providerTurnId,
        promptUuid: turn.promptUuid,
        promptEcho: turn.promptEcho,
        promptStarted: turn.promptStarted,
        promptEchoMode: query.promptEchoMode,
        subagents: input.subagents.read(turn),
        steerUuids: [...turn.steerUuids],
        pendingSteers: [...turn.pendingSteers].flatMap(([uuid, steer]) =>
          steer.written()
            ? [
                {
                  uuid,
                  messageId: steer.messageId,
                  text: steer.text,
                  requeuedIfUnread: steer.requeuedIfUnread,
                  direct: steer.direct,
                },
              ]
            : [],
        ),
        ...(turn.heldResult === undefined ? {} : { heldResult: turn.heldResult }),
        toolUseBatches: [...turn.unresolvedToolUseBatches],
        streamedToolUseIds: [...turn.toolCalls.values()].flatMap((call) =>
          call.streamed === true ? [call.nativeItemId] : [],
        ),
        backgroundWork: {
          tasks: [
            ...(Ref.getUnsafe(input.pendingBackgroundTasks).get(query.nativeThreadId)?.values() ??
              []),
          ],
          awaitedTaskIds: [
            ...(Ref.getUnsafe(input.awaitedBackgroundTasks).get(query.nativeThreadId) ?? []),
          ],
          ...(scheduledWakeup === undefined ? {} : { scheduledWakeup }),
          wakeReplay: tracker.replayState(),
          ...(pendingWakeup === undefined
            ? {}
            : {
                pendingWakeup,
                lastWakeupCallAtMs: tracker.lastWakeupCallAtMs(),
              }),
        },
        ...(query.query.keeper === undefined ? {} : { cli: query.query.keeper.cli }),
      });
    } catch (cause) {
      // No state, no reattach: the shutdown closes the CLI and the run is continued after
      // the restart, as without t3-keeper.
      runFork(
        Effect.logWarning("t3-keeper turn state not recorded", {
          threadId: input.threadId,
          cause,
        }),
      );
      return null;
    }
  };
  if (query.query.keeper !== undefined) {
    registerKeeperTurnState(input.threadId, readKeeperTurnState);
  }
  return () => unregisterKeeperTurnState(input.threadId, readKeeperTurnState);
});
