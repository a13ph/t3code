import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { isQuestionToolName, isStopHookNotice } from "@t3tools/shared/turnFoldReplies";

import {
  findTerminalTurnFoldAssistantIndex,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "../turnFoldReplies.ts";
import { selectTurnFoldReplies } from "../work-log/foldReplies.ts";
import type { ReplyTimelineStep } from "../work-log/questionLeadIns.ts";
import { restatedFinalAnswers, type FinalAnswerStep } from "../work-log/replacedReplies.ts";

type AssistantItem = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;

export interface SpokenReply {
  readonly messageId: string;
  readonly text: string;
}

function readable(item: AssistantItem): boolean {
  return (
    !item.streaming &&
    item.status === "completed" &&
    !item.textOmitted &&
    item.phase !== "commentary" &&
    item.phase !== "partial_answer" &&
    item.text.trim().length > 0
  );
}

function replyStep(item: OrchestrationV2TurnItem): ReplyTimelineStep {
  if (item.type === "assistant_message") {
    return { kind: "reply", id: item.messageId, text: item.text };
  }
  if (item.type === "reasoning") return { kind: "reasoning" };
  if (item.type === "dynamic_tool" && isQuestionToolName(item.toolName)) {
    return { kind: "question-call" };
  }
  return { kind: "other" };
}

/**
 * The replies to read aloud for a finished run, oldest first: its last reply, and the earlier
 * ones the timeline keeps in view beside it, such as an answer a Stop hook or a steer went on
 * past. Null while the last provider turn has no complete reply. Most providers leave the
 * phase of an ordinary answer unset, so only a phase that says "not the answer" rules one out.
 */
export function selectSpokenReplies(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "status" | "userMessageId" | "activeAttemptId">;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "id" | "ordinal" | "runAttemptId" | "status">
  >;
  readonly rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>;
}): ReadonlyArray<SpokenReply> | null {
  const { run } = input;
  if (run.status !== "completed") return null;
  const turn = run.activeAttemptId
    ? latestProviderTurnForAttempt(input.providerTurns, run.activeAttemptId)
    : undefined;
  if (run.activeAttemptId && turn?.status !== "completed") return null;

  const own = input.rows.flatMap(({ item }) => (item.runId === run.id ? [item] : []));
  // The user read what led into a question before answering it.
  const items = own.slice(
    own.findLastIndex((item) => item.type === "user_input_request" && item.status === "completed") +
      1,
  );
  const last = items.findLast(
    (item) =>
      item.type === "user_message" ||
      (item.type === "assistant_message" && item.delivery !== "async"),
  );
  if (
    last?.type !== "assistant_message" ||
    !readable(last) ||
    (turn && last.providerTurnId !== turn.id)
  )
    return null;

  const entries: TurnFoldReplyEntry[] = [];
  const steps: ReplyTimelineStep[] = [];
  const finals: FinalAnswerStep[] = [];
  for (const item of items) {
    if (item.type === "user_message") {
      if (item.messageId === run.userMessageId) continue;
      entries.push({ kind: "steer" });
      finals.push({ kind: "user", runId: run.id });
      continue;
    }
    if (item.type === "assistant_message") {
      if (!item.text.trim()) continue;
      entries.push({
        kind: "assistant",
        id: item.messageId,
        text: item.text,
        phase: item.phase,
        delivery: item.delivery,
      });
      finals.push({
        kind: "reply",
        id: item.messageId,
        runId: run.id,
        text: item.text,
        finalAnswer: item.phase === "final_answer",
        sent: false,
        completed: item.status === "completed" && !item.streaming,
      });
    } else {
      entries.push(turnItemFoldReplyEntry(item));
      if (isStopHookNotice(item)) finals.push({ kind: "stop-hook", runId: run.id });
    }
    steps.push(replyStep(item));
  }
  const restated = restatedFinalAnswers(finals);
  const fold = selectTurnFoldReplies(entries, steps, restated);
  const terminal = entries[findTerminalTurnFoldAssistantIndex(entries)];
  return items.flatMap((item) => {
    if (item.type !== "assistant_message" || item.delivery === "async" || !readable(item))
      return [];
    const id = item.messageId;
    const shown =
      (terminal?.kind === "assistant" && terminal.id === id) ||
      ((fold.retainedIds.has(id) || item.phase === "final_answer") &&
        !restated.has(id) &&
        !fold.replacedIds.has(id));
    return shown ? [{ messageId: id, text: item.text }] : [];
  });
}
