import type { OrchestrationV2ProjectedTurnItem, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { isQuestionToolName } from "@t3tools/shared/turnFoldReplies";

type QuestionLeadInRow = Pick<OrchestrationV2ProjectedTurnItem, "sourceItemId"> & {
  readonly item: Pick<OrchestrationV2TurnItem, "type"> & {
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly persistentOutput?: boolean;
    readonly toolName?: string | null | undefined;
    readonly workDetailsUnread?: boolean | undefined;
  };
};

/**
 * Replies written right before a question, which clients keep visible beside it. A refused
 * question's are sent too: clients compare the full texts to decide whether those fold.
 */
export function questionLeadInReplyIds<Row extends QuestionLeadInRow>(
  rows: ReadonlyArray<Row>,
  onUnreadRow: ((row: Row) => void) | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (row.item.type === "dynamic_tool" && row.item.status === "failed") {
      if (row.item.workDetailsUnread === true) onUnreadRow?.(row);
      if (!isQuestionToolName(row.item.toolName)) continue;
    } else if (row.item.type !== "user_input_request") {
      continue;
    }
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const before = rows[cursor]!;
      // Clients pair the text with the question across a notice or a steer.
      if (before.item.type === "system_notice" || before.item.type === "user_message") continue;
      if (before.item.type === "assistant_message") {
        ids.add(String(before.sourceItemId));
        continue;
      }
      if (before.item.type === "reasoning" || before.item.type === "checkpoint") continue;
      // A message sent with send_to_user leads into the question like the text before it.
      if (before.item.persistentOutput === true) continue;
      if (before.item.type !== "dynamic_tool") break;
      if (before.item.workDetailsUnread === true) {
        onUnreadRow?.(before);
        break;
      }
      if (!isQuestionToolName(before.item.toolName)) break;
    }
  }
  return ids;
}
