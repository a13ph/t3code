import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { replyAsks, replyMayAsk } from "./askLine.ts";

/** How many of the newest replies since the user last wrote are searched for an ask. */
const ASK_SEARCH_DEPTH = 50;

interface Reply {
  readonly id: string;
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
  readonly text: string;
}

const newestFirst = (left: Reply, right: Reply) =>
  DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt) ||
  (right.id > left.id ? 1 : right.id < left.id ? -1 : 0);

/**
 * The reply that asks, from the assistant replies created since the user last wrote, newest
 * first and cut to `ASK_SEARCH_DEPTH`, keeping only those `replyMayAsk` passes. Once the user
 * has written, the newest of them that asks counts, so a later reply that asks nothing does not
 * clear the ask. In a thread the user never wrote in, only the newest reply counts.
 */
const askingReply = (
  candidates: ReadonlyArray<Reply>,
  newestReplyId: string | null,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
) =>
  candidates
    .toSorted(newestFirst)
    .find(
      (reply) =>
        (latestUserAuthoredMessageAt !== null || reply.id === newestReplyId) &&
        replyAsks(reply.text),
    ) ?? null;

/** No message the user wrote and no answered question followed the asking reply. */
const replyStillAsks = (input: {
  readonly reply: Reply | null;
  readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
  readonly latestAnsweredInputAt: DateTime.Utc | null;
}) => {
  const { reply } = input;
  if (reply === null) return false;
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
  const replies = projection.messages
    .filter((message) => message.role === "assistant")
    .map((message) => ({
      id: message.id,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      text: message.text,
    }))
    .toSorted(newestFirst);
  const recent = replies
    .filter(
      (reply) =>
        latestUserAuthoredMessageAt === null ||
        DateTime.isGreaterThan(reply.createdAt, latestUserAuthoredMessageAt),
    )
    .slice(0, ASK_SEARCH_DEPTH);
  return replyStillAsks({
    reply: askingReply(
      recent.filter((reply) => replyMayAsk(reply.text)),
      replies[0]?.id ?? null,
      latestUserAuthoredMessageAt,
    ),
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

/**
 * The shell query's columns for `latestReplyStillAsks` on thread `t`: the id of the newest
 * reply, and as a JSON array the replies among the `ASK_SEARCH_DEPTH` newest since
 * `latestUserAuthoredMessageAt` whose text holds a question mark emoji or ends in a question
 * mark. The thread's message index bounds the scan to those replies.
 */
export const latestReplyColumns = (
  sql: SqlClient.SqlClient,
  awarenessOnly: boolean,
  latestUserAuthoredMessageAt: Statement.Fragment,
) => {
  // REPLY_TAIL_CHARS of askLine.ts: blanks and emphasis marks after the question mark.
  const tail = sql`' *_' || char(9, 13, 10)`;
  const newestReplyId = sql`(
      SELECT newest.message_id
      FROM orchestration_v2_projection_messages newest
      WHERE newest.thread_id = t.thread_id AND newest.role = 'assistant'
      ORDER BY newest.created_at DESC, newest.message_id DESC
      LIMIT 1
    )`;
  const candidatesAmong = (depth: number) => sql`(
      SELECT json_group_array(json_object(
        'id', recent.id, 'createdAt', recent.created_at,
        'updatedAt', recent.updated_at, 'text', recent.text
      ))
      FROM (
        SELECT reply.message_id AS id, reply.created_at, reply.updated_at,
          json_extract(reply.payload_json, '$.text') AS text
        FROM orchestration_v2_projection_messages reply
        WHERE reply.thread_id = t.thread_id AND reply.role = 'assistant'
          AND reply.created_at > coalesce(${latestUserAuthoredMessageAt}, '')
        ORDER BY reply.created_at DESC, reply.message_id DESC
        LIMIT ${depth}
      ) recent
      WHERE instr(recent.text, '❓') > 0 OR substr(rtrim(recent.text, ${tail}), -1) = '?'
    )`;
  // SQLite refuses a correlated LIMIT, so the depth is picked outside the subquery. Before the
  // user has written only the newest reply counts, so only it is read.
  const askCandidates = sql`CASE WHEN ${latestUserAuthoredMessageAt} IS NULL
      THEN ${candidatesAmong(1)} ELSE ${candidatesAmong(ASK_SEARCH_DEPTH)} END`;
  const latestAnsweredInputAt = sql`(
      SELECT max(answered.resolved_at)
      FROM orchestration_v2_projection_runtime_requests answered
      WHERE answered.thread_id = t.thread_id
        AND answered.status = 'resolved'
        AND answered.kind = 'user_input'
    )`;
  return sql`${awarenessOnly ? sql`NULL` : newestReplyId} AS latest_reply_id,
              ${awarenessOnly ? sql`NULL` : askCandidates} AS latest_reply_asks_json,
              ${awarenessOnly ? sql`NULL` : latestAnsweredInputAt} AS latest_answered_input_at`;
};

/** `latestReplyStillAsks` from a row holding `latestReplyColumns`. */
export const latestReplyRowStillAsks = (
  row: {
    readonly latest_reply_id: string | null;
    readonly latest_reply_asks_json: string | null;
    readonly latest_answered_input_at: string | null;
  },
  latestUserAuthoredMessageAt: DateTime.Utc | null,
) => {
  const candidates =
    row.latest_reply_asks_json === null
      ? []
      : (
          JSON.parse(row.latest_reply_asks_json) as ReadonlyArray<{
            readonly id: string;
            readonly createdAt: string;
            readonly updatedAt: string;
            readonly text: string;
          }>
        ).map((reply) => ({
          id: reply.id,
          createdAt: DateTime.makeUnsafe(reply.createdAt),
          updatedAt: DateTime.makeUnsafe(reply.updatedAt),
          text: reply.text,
        }));
  return replyStillAsks({
    reply: askingReply(candidates, row.latest_reply_id, latestUserAuthoredMessageAt),
    latestUserAuthoredMessageAt,
    latestAnsweredInputAt:
      row.latest_answered_input_at === null
        ? null
        : DateTime.makeUnsafe(row.latest_answered_input_at),
  });
};
