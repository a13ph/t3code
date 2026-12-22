import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as SqlClient from "effect/sql/SqlClient";

import { hasAskLine } from "./askLine.ts";

/**
 * The latest assistant reply asks, and no message the user wrote and no answered question
 * followed it. The shell SQL selects the same reply, ordered by creation.
 */
const replyStillAsks = (input: {
  readonly reply: { readonly text: string; readonly updatedAt: DateTime.Utc } | null;
  readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
  readonly latestAnsweredInputAt: DateTime.Utc | null;
}) => {
  const { reply } = input;
  if (reply === null || !hasAskLine(reply.text)) return false;
  const movedOn = (at: DateTime.Utc | null) =>
    at !== null && DateTime.isGreaterThan(at, reply.updatedAt);
  return !movedOn(input.latestUserAuthoredMessageAt) && !movedOn(input.latestAnsweredInputAt);
};

const latestOf = (times: ReadonlyArray<DateTime.Utc>) =>
  times.reduce<DateTime.Utc | null>(
    (latest, time) => (latest === null || DateTime.isGreaterThan(time, latest) ? time : latest),
    null,
  );

export function latestReplyStillAsks(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runtimeRequests">,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
): boolean {
  const reply =
    projection.messages
      .filter((message) => message.role === "assistant")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt) ||
          (right.id > left.id ? 1 : right.id < left.id ? -1 : 0),
      )[0] ?? null;
  return replyStillAsks({
    reply,
    latestUserAuthoredMessageAt,
    latestAnsweredInputAt: latestOf(
      projection.runtimeRequests.flatMap((request) =>
        request.kind === "user_input" &&
        request.status === "resolved" &&
        request.resolvedAt !== null
          ? [request.resolvedAt]
          : [],
      ),
    ),
  });
}

/** The shell query's columns on the latest reply of thread `t`. */
export const latestReplyColumns = (sql: SqlClient.SqlClient, awarenessOnly: boolean) => {
  // Ordered by creation, the thread's message index stops at the newest reply.
  const latestReplyAt = sql`(
      SELECT reply.updated_at
      FROM orchestration_v2_projection_messages reply
      WHERE reply.thread_id = t.thread_id AND reply.role = 'assistant'
      ORDER BY reply.created_at DESC, reply.message_id DESC
      LIMIT 1
    )`;
  // The same reply as latestReplyAt; only a text holding a question mark emoji leaves SQL.
  const latestReplyAskText = sql`(
      SELECT CASE
        WHEN instr(json_extract(reply.payload_json, '$.text'), '❓') > 0
          THEN json_extract(reply.payload_json, '$.text')
        ELSE NULL
      END
      FROM orchestration_v2_projection_messages reply
      WHERE reply.thread_id = t.thread_id AND reply.role = 'assistant'
      ORDER BY reply.created_at DESC, reply.message_id DESC
      LIMIT 1
    )`;
  const latestAnsweredInputAt = sql`(
      SELECT max(answered.resolved_at)
      FROM orchestration_v2_projection_runtime_requests answered
      WHERE answered.thread_id = t.thread_id
        AND answered.status = 'resolved'
        AND answered.kind = 'user_input'
    )`;
  return sql`${awarenessOnly ? sql`NULL` : latestReplyAt} AS latest_reply_at,
              ${awarenessOnly ? sql`NULL` : latestReplyAskText} AS latest_reply_ask_text,
              ${awarenessOnly ? sql`NULL` : latestAnsweredInputAt} AS latest_answered_input_at`;
};

/** `latestReplyStillAsks` from a row holding `latestReplyColumns`. */
export const latestReplyRowStillAsks = (
  row: {
    readonly latest_reply_at: string | null;
    readonly latest_reply_ask_text: string | null;
    readonly latest_answered_input_at: string | null;
  },
  latestUserAuthoredMessageAt: DateTime.Utc | null,
) =>
  replyStillAsks({
    reply:
      row.latest_reply_at === null || row.latest_reply_ask_text === null
        ? null
        : {
            text: row.latest_reply_ask_text,
            updatedAt: DateTime.makeUnsafe(row.latest_reply_at),
          },
    latestUserAuthoredMessageAt,
    latestAnsweredInputAt:
      row.latest_answered_input_at === null
        ? null
        : DateTime.makeUnsafe(row.latest_answered_input_at),
  });
