import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

/**
 * The open work a reattached run had before the restart, from its stored rows: its native
 * subagents, their cards, and its open tool calls on the root thread. The run tracks them as if
 * this server had ingested their events, so it waits on them and ends them with it.
 */
export function reattachedRunWork(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "threadId">;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly isSettledSubagentStatus: (status: OrchestrationV2Subagent["status"]) => boolean;
  readonly isSettledTurnItemStatus: (status: OrchestrationV2TurnItem["status"]) => boolean;
  readonly processBoundToolCallTypes: ReadonlySet<OrchestrationV2TurnItem["type"]>;
}) {
  const { run, turnItems, subagents } = input;
  const openSubagents = subagents.filter(
    (subagent) => !input.isSettledSubagentStatus(subagent.status),
  );
  return {
    childThreadBySubagent: new Map(
      openSubagents.map((subagent) => [subagent.id, subagent.threadId]),
    ),
    open: {
      subagents: new Map(openSubagents.map((subagent) => [subagent.id, subagent])),
      turnItems: new Map(
        turnItems.flatMap((item) =>
          item.type === "subagent" &&
          item.origin === "provider_native" &&
          item.runId === run.id &&
          !input.isSettledTurnItemStatus(item.status)
            ? [[item.subagentId, item] as const]
            : [],
        ),
      ),
      linkedChildThreadIds: new Set(
        subagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
      ),
    },
    rootToolCallIds: turnItems.flatMap((item) =>
      item.runId === run.id &&
      item.threadId === run.threadId &&
      input.processBoundToolCallTypes.has(item.type) &&
      !input.isSettledTurnItemStatus(item.status)
        ? [item.id]
        : [],
    ),
  };
}
