import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { replyAsks, replyMayAsk } from "./askLine.ts";

/** How many of the newest replies since the user last wrote are searched for an ask. */
const ASK_SEARCH_DEPTH = 50;

/** The ask reader is on; when off, the shell neither reads nor keeps its verdicts. */
export const askReaderEnabled = Config.Boolean("T3CODE_ASK_READER").pipe(Config.withDefault(false));

/**
 * The ask reader's verdicts, keyed by reply. A reply whose `updated_at` is no longer
 * `reply_updated_at` has no verdict; `published` is 1 once clients were sent the shell. Not a
 * numbered migration, since upstream takes the next numbers.
 */
export const ensureAskVerdictsTable = Effect.fn("ensureAskVerdictsTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_ask_verdicts (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      asks INTEGER NOT NULL,
      reader TEXT NOT NULL,
      read_at TEXT NOT NULL,
      reply_updated_at TEXT NOT NULL,
      published INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_ask_verdicts_thread_idx
    ON orchestration_v2_ask_verdicts(thread_id)
  `;
});

interface Reply {
  readonly id: string;
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
  readonly text: string;
  /** The ask reader judged this reply, unchanged since it read it, to ask. */
  readonly readerAsks: boolean;
}

const newestFirst = (left: Reply, right: Reply) =>
  DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt) ||
  (right.id > left.id ? 1 : right.id < left.id ? -1 : 0);

/**
 * The newest asking reply among `candidates`: the replies since the user last wrote, cut to
 * `ASK_SEARCH_DEPTH`, that `replyMayAsk` passes or the ask reader judged to ask. Later replies
 * that ask nothing do not clear it. In a thread the user never wrote in, only the newest counts.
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
        (reply.readerAsks || replyAsks(reply.text)),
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

/**
 * `readerAsks` maps each reply the ask reader judged to ask to its `updated_at` when read, as
 * stored in `orchestration_v2_ask_verdicts` with `asks = 1`. A reply changed since then does not
 * count.
 */
export function latestReplyStillAsks(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runtimeRequests">,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
  readerAsks: ReadonlyMap<string, string> = new Map(),
): boolean {
  const readFresh = (id: string, updatedAt: DateTime.Utc) => {
    const readAt = readerAsks.get(id);
    return readAt !== undefined && Date.parse(readAt) === DateTime.toEpochMillis(updatedAt);
  };
  const replies = projection.messages
    .filter((message) => message.role === "assistant")
    .map((message) => ({
      id: message.id,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      text: message.text,
      readerAsks: readFresh(message.id, message.updatedAt),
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
      recent.filter((reply) => reply.readerAsks || replyMayAsk(reply.text)),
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
 * The shell query's columns for `latestReplyStillAsks` on thread `t`: the newest reply's id, and
 * as JSON the replies among the `ASK_SEARCH_DEPTH` newest since the user last wrote that hold a
 * question mark emoji, end in a question mark, or, with `readerVerdicts`, have an asking verdict.
 */
export const latestReplyColumns = (
  sql: SqlClient.SqlClient,
  awarenessOnly: boolean,
  latestUserAuthoredMessageAt: Statement.Fragment,
  readerVerdicts: boolean,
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
  const candidatesByText = (depth: number) => sql`(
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
  const candidatesWithVerdicts = (depth: number) => sql`(
      SELECT json_group_array(json_object(
        'id', recent.id, 'createdAt', recent.created_at,
        'updatedAt', recent.updated_at, 'text', recent.text,
        'readerAsks', recent.reader_asks
      ))
      FROM (
        SELECT reply.message_id AS id, reply.created_at, reply.updated_at,
          json_extract(reply.payload_json, '$.text') AS text,
          EXISTS (
            SELECT 1 FROM orchestration_v2_ask_verdicts verdict
            WHERE verdict.message_id = reply.message_id AND verdict.asks = 1
              AND verdict.reply_updated_at = reply.updated_at
          ) AS reader_asks
        FROM orchestration_v2_projection_messages reply
        WHERE reply.thread_id = t.thread_id AND reply.role = 'assistant'
          AND reply.created_at > coalesce(${latestUserAuthoredMessageAt}, '')
        ORDER BY reply.created_at DESC, reply.message_id DESC
        LIMIT ${depth}
      ) recent
      WHERE instr(recent.text, '❓') > 0 OR substr(rtrim(recent.text, ${tail}), -1) = '?'
        OR recent.reader_asks = 1
    )`;
  const candidatesAmong = (depth: number) =>
    readerVerdicts ? candidatesWithVerdicts(depth) : candidatesByText(depth);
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
            readonly readerAsks?: number;
          }>
        ).map((reply) => ({
          id: reply.id,
          createdAt: DateTime.makeUnsafe(reply.createdAt),
          updatedAt: DateTime.makeUnsafe(reply.updatedAt),
          text: reply.text,
          readerAsks: reply.readerAsks === 1,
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
