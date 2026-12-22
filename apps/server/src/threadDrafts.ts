import {
  OrchestrationMessageContext,
  type ThreadDraft,
  type ThreadDraftChanges,
  ThreadDraftEdit,
  ThreadDraftError,
  type ThreadDraftPutInput,
  type ThreadDraftPutResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

/** Keeps each thread's unsent message, so every client of this server shows the same one. */
export class ThreadDrafts extends Context.Service<
  ThreadDrafts,
  {
    /** Saves an edit made on the newest revision; any other edit gets that revision back. */
    readonly put: (
      input: ThreadDraftPutInput,
    ) => Effect.Effect<ThreadDraftPutResult, ThreadDraftError>;
    /**
     * Drafts changed after `after`, then every later change. The first item is always sent, and a
     * failed read is tried again with the next change instead of ending the stream.
     */
    readonly changes: (after: number) => Stream.Stream<ThreadDraftChanges>;
  }
>()("t3/threadDrafts") {}

const KEPT_EDITS = 8;
const EMPTY_DRAFT_KEPT_MS = 30 * 24 * 60 * 60 * 1_000;

const Row = Schema.Struct({
  threadId: ThreadId,
  revision: Schema.Int,
  text: Schema.String,
  contextJson: Schema.NullOr(Schema.String),
  editsJson: Schema.String,
});
const decodeRow = Schema.decodeUnknownEffect(Row);
const ContextJson = Schema.fromJsonString(OrchestrationMessageContext);
const decodeContext = Schema.decodeUnknownEffect(ContextJson);
const encodeContext = Schema.encodeEffect(ContextJson);
const EditsJson = Schema.fromJsonString(Schema.Array(ThreadDraftEdit));
const decodeEdits = Schema.decodeUnknownEffect(EditsJson);
const encodeEdits = Schema.encodeEffect(EditsJson);

/** One unreadable part costs that part only, never the draft or the other drafts. */
const readable =
  (threadId: unknown, part: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning(`Could not read a draft's ${part}.`, { threadId, cause }),
      ),
      Effect.option,
    );

const toDraft = Effect.fnUntraced(function* (raw: { readonly threadId?: unknown }) {
  const row = yield* decodeRow(raw).pipe(readable(raw.threadId, "row"));
  if (Option.isNone(row)) return undefined;
  const { contextJson, editsJson, threadId, revision, text } = row.value;
  const context =
    contextJson === null
      ? Option.none()
      : yield* decodeContext(contextJson).pipe(readable(threadId, "context"));
  const edits = yield* decodeEdits(editsJson).pipe(readable(threadId, "edits"));
  const draft: ThreadDraft = {
    threadId,
    revision,
    text,
    edits: Option.getOrElse(edits, () => []),
    ...(Option.isSome(context) ? { context: context.value } : {}),
  };
  return { draft, contextJson };
});

const failure = (message: string) => (cause: unknown) => new ThreadDraftError({ message, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than by a numbered migration, whose number upstream would also take.
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_thread_drafts (
      thread_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      text TEXT NOT NULL,
      context_json TEXT,
      edits_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_thread_drafts_revision ON fork_thread_drafts (revision)
  `;
  const startedAt = yield* Clock.currentTimeMillis;
  // A revision is the time of its edit in milliseconds, unless the clock went back.
  yield* sql`
    DELETE FROM fork_thread_drafts
    WHERE (TRIM(text) = '' AND revision < ${startedAt - EMPTY_DRAFT_KEPT_MS})
      OR thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      )
  `.pipe(
    Effect.catch((cause) => Effect.logWarning("Could not remove outdated drafts.", { cause })),
  );

  const writes = yield* Semaphore.make(1);
  // A subscriber reads the rows itself, so a slow one needs only the newest signal.
  const changed = yield* PubSub.sliding<void>(1);
  const columns = sql`
    thread_id AS "threadId", revision, text,
    context_json AS "contextJson", edits_json AS "editsJson"
  `;

  const put: ThreadDrafts["Service"]["put"] = Effect.fn("ThreadDrafts.put")(
    function* ({ threadId, baseRevision, text, context, edit }) {
      const contextJson =
        context === undefined || context.records.length === 0
          ? null
          : yield* encodeContext(context).pipe(
              Effect.mapError(failure("The draft's context is invalid.")),
            );
      const [row] = yield* sql<{ readonly threadId: string }>`
        SELECT ${columns} FROM fork_thread_drafts WHERE thread_id = ${threadId}
      `.pipe(Effect.mapError(failure("Could not read the draft.")));
      const current = row && (yield* toDraft(row));
      const edits = [
        ...(current?.draft.edits ?? []).filter(({ client }) => client !== edit.client),
        edit,
      ].slice(-KEPT_EDITS);
      const editsJson = yield* encodeEdits(edits).pipe(
        Effect.mapError(failure("The draft's edit is invalid.")),
      );
      if (current !== undefined) {
        const { draft } = current;
        if (draft.text === text && current.contextJson === contextJson) {
          // Nothing for other clients to see, so the revision stays.
          yield* sql`
            UPDATE fork_thread_drafts SET edits_json = ${editsJson} WHERE thread_id = ${threadId}
          `.pipe(Effect.mapError(failure("Could not save the draft.")));
          return { accepted: true, draft: { ...draft, edits } };
        }
        if (draft.revision !== baseRevision) return { accepted: false, draft };
      }
      // The clock leads, so a database put back from an older copy never reuses a revision.
      const now = yield* Clock.currentTimeMillis;
      const [saved] = yield* sql<{ readonly revision: number }>`
        INSERT INTO fork_thread_drafts (thread_id, revision, text, context_json, edits_json)
        VALUES (
          ${threadId},
          MAX(${now}, (SELECT COALESCE(MAX(revision), 0) + 1 FROM fork_thread_drafts)),
          ${text},
          ${contextJson},
          ${editsJson}
        )
        ON CONFLICT (thread_id) DO UPDATE SET
          revision = excluded.revision,
          text = excluded.text,
          context_json = excluded.context_json,
          edits_json = excluded.edits_json
        RETURNING revision
      `.pipe(Effect.mapError(failure("Could not save the draft.")));
      yield* PubSub.publish(changed, undefined);
      return {
        accepted: true,
        draft: {
          threadId,
          revision: saved!.revision,
          text,
          edits,
          ...(contextJson === null || context === undefined ? {} : { context }),
        },
      };
    },
    (effect) => writes.withPermits(1)(effect),
  );

  const changes: ThreadDrafts["Service"]["changes"] = (after) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the first read, so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changed);
        const seen = yield* Ref.make(after);
        const next = Effect.gen(function* () {
          const cursor = yield* Ref.get(seen);
          const rows = yield* sql<{ readonly threadId: string; readonly revision: number }>`
            SELECT ${columns} FROM fork_thread_drafts WHERE revision > ${cursor} ORDER BY revision
          `;
          const last = rows.at(-1);
          if (last !== undefined) yield* Ref.set(seen, last.revision);
          const drafts = yield* Effect.forEach(rows, toDraft);
          return { drafts: drafts.flatMap((row) => (row === undefined ? [] : [row.draft])) };
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not read the drafts.", { cause }).pipe(
              Effect.as({ drafts: [] }),
            ),
          ),
        );
        return Stream.concat(
          Stream.fromEffect(next),
          Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect(() => next),
            Stream.filter(({ drafts }) => drafts.length > 0),
          ),
        );
      }),
    );

  return ThreadDrafts.of({ put, changes });
});

export const layer = Layer.effect(ThreadDrafts, make);
