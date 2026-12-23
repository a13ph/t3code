import { assert, it } from "@effect/vitest";
import { ComposerContextId, OrchestrationMessageContext, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "./persistence/Sqlite.ts";
import * as ThreadDrafts from "./threadDrafts.ts";

const layer = ThreadDrafts.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

const decodeMessageContext = Schema.decodeUnknownEffect(OrchestrationMessageContext);

let edits = 0;
const edit = (client = "phone") => ({ client, edit: (edits += 1) });

const firstChanges = (drafts: ThreadDrafts.ThreadDrafts["Service"], after: number) =>
  drafts.changes(after).pipe(
    Stream.take(1),
    Stream.runCollect,
    Effect.map((items) => items[0]!.drafts),
  );

it.layer(layer)("ThreadDrafts", (it) => {
  it.effect("saves an edit made on the newest revision and refuses any other", () =>
    Effect.gen(function* () {
      const drafts = yield* ThreadDrafts.ThreadDrafts;
      const threadId = ThreadId.make("stale");
      const first = yield* drafts.put({ threadId, baseRevision: 0, edit: edit(), text: "one" });
      assert.isTrue(first.accepted);
      const second = yield* drafts.put({
        threadId,
        baseRevision: first.draft.revision,
        edit: edit(),
        text: "one two",
      });
      assert.isTrue(second.accepted);
      assert.isAbove(second.draft.revision, first.draft.revision);

      const stale = yield* drafts.put({
        threadId,
        baseRevision: first.draft.revision,
        edit: edit(),
        text: "one three",
      });
      const { history, startedAt, ...refusal } = stale;
      assert.deepStrictEqual(refusal, { accepted: false, draft: second.draft });
      assert.strictEqual(history?.newest, second.draft.revision);
      assert.strictEqual(history?.starts.at(-1)?.startedAt, startedAt);

      // A put repeated after its answer was lost is no conflict and no change.
      const repeated = yield* drafts.put({
        threadId,
        baseRevision: first.draft.revision,
        edit: edit(),
        text: "one two",
      });
      assert.deepInclude(repeated, { accepted: true });
      assert.strictEqual(repeated.draft.revision, second.draft.revision);
    }),
  );

  it.effect("accepts one of two edits made on the same revision at once", () =>
    Effect.gen(function* () {
      const drafts = yield* ThreadDrafts.ThreadDrafts;
      const threadId = ThreadId.make("race");
      const results = yield* Effect.forEach(
        ["left", "right"],
        (text) => drafts.put({ threadId, baseRevision: 0, edit: edit(), text }),
        { concurrency: "unbounded" },
      );
      assert.lengthOf(
        results.filter(({ accepted }) => accepted),
        1,
      );
      assert.strictEqual(results[0]!.draft.text, results[1]!.draft.text);
    }),
  );

  it.effect("sends only what changed after a revision, and an empty first answer", () =>
    Effect.gen(function* () {
      const drafts = yield* ThreadDrafts.ThreadDrafts;
      const older = yield* drafts.put({
        threadId: ThreadId.make("older"),
        baseRevision: 0,
        edit: edit(),
        text: "older",
      });
      const newer = yield* drafts.put({
        threadId: ThreadId.make("newer"),
        baseRevision: 0,
        edit: edit(),
        text: "newer",
      });
      assert.deepStrictEqual(yield* firstChanges(drafts, older.draft.revision), [newer.draft]);
      assert.deepStrictEqual(yield* firstChanges(drafts, newer.draft.revision), []);
    }),
  );

  it.effect("streams later edits, a cleared draft included", () =>
    Effect.gen(function* () {
      const drafts = yield* ThreadDrafts.ThreadDrafts;
      const threadId = ThreadId.make("streamed");
      const start = yield* drafts.put({ threadId, baseRevision: 0, edit: edit(), text: "to send" });
      const subscribed = yield* Deferred.make<void>();
      const seen = yield* drafts.changes(start.draft.revision).pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.takeUntil(({ drafts }) => drafts.some(({ text }) => text === "")),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const cleared = yield* drafts.put({
        threadId,
        baseRevision: start.draft.revision,
        edit: edit(),
        text: "",
      });
      assert.deepStrictEqual((yield* Fiber.join(seen)).at(-1), { drafts: [cleared.draft] });
    }),
  );

  it.effect("returns the records of a draft's chips as they were saved", () =>
    Effect.gen(function* () {
      const drafts = yield* ThreadDrafts.ThreadDrafts;
      const threadId = ThreadId.make("chips");
      const context = yield* decodeMessageContext({
        version: 1,
        records: [
          {
            version: 1,
            kind: "terminal",
            contextId: ComposerContextId.make("log"),
            label: "Terminal lines 1-2",
            terminalId: "default",
            terminalLabel: "Terminal",
            lineStart: 1,
            lineEnd: 2,
            text: "npm test\nok",
          },
        ],
      });
      // An unreadable record is dropped on decoding, which would leave nothing to compare.
      assert.lengthOf(context.records, 1);
      const saved = yield* drafts.put({
        threadId,
        baseRevision: 0,
        edit: edit(),
        text: "why?",
        context,
      });
      assert.deepStrictEqual(saved.draft.context, context);
      const again = yield* drafts.put({
        threadId,
        baseRevision: 0,
        edit: edit(),
        text: "why?",
        context,
      });
      assert.strictEqual(again.draft.revision, saved.draft.revision);
      assert.deepStrictEqual(again.draft.context, context);
    }),
  );

  it.effect("names the last saved edit of each client, a repeated one included", () =>
    Effect.gen(function* () {
      const drafts = yield* ThreadDrafts.ThreadDrafts;
      const threadId = ThreadId.make("edits");
      const put = (client: string, number: number, baseRevision: number, text: string) =>
        drafts.put({ threadId, baseRevision, text, edit: { client, edit: number } });
      const first = yield* put("phone", 1, 0, "one");
      const second = yield* put("desk", 1, first.draft.revision, "two");
      const refused = yield* put("phone", 2, first.draft.revision, "three");
      assert.isFalse(refused.accepted);
      yield* put("phone", 3, first.draft.revision, "two");
      const [draft] = yield* firstChanges(drafts, second.draft.revision - 1);
      assert.deepStrictEqual(draft?.edits, [
        { client: "desk", edit: 1 },
        { client: "phone", edit: 3 },
      ]);

      let last = second.draft;
      for (let client = 0; client < 10; client += 1) {
        last = (yield* put(`client-${client}`, 1, last.revision, `text ${client}`)).draft;
      }
      assert.lengthOf(last.edits, 8);
      assert.strictEqual(last.edits.at(-1)?.client, "client-9");
    }),
  );
});

it.effect("goes on after a draft or a read that fails", () =>
  Effect.gen(function* () {
    const drafts = yield* ThreadDrafts.ThreadDrafts;
    const sql = yield* SqlClient.SqlClient;
    const broken = ThreadId.make("broken");
    const threadId = ThreadId.make("fine");
    yield* drafts.put({ threadId: broken, baseRevision: 0, edit: edit(), text: "kept" });
    yield* sql`UPDATE fork_thread_drafts SET context_json = '{', edits_json = '{'`;
    const start = yield* drafts.put({ threadId, baseRevision: 0, edit: edit(), text: "a" });
    const read = yield* firstChanges(drafts, 0);
    assert.deepStrictEqual(
      read.map(({ text }) => text),
      ["kept", "a"],
    );
    assert.isUndefined(read[0]?.context);

    yield* sql`ALTER TABLE fork_thread_drafts RENAME TO away`;
    const subscribed = yield* Deferred.make<void>();
    const seen = yield* drafts.changes(start.draft.revision).pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);
    yield* sql`ALTER TABLE away RENAME TO fork_thread_drafts`;
    const saved = yield* drafts.put({
      threadId,
      baseRevision: start.draft.revision,
      edit: edit(),
      text: "b",
    });
    const items = yield* Fiber.join(seen);
    assert.deepStrictEqual(items[0]?.drafts, []);
    assert.deepStrictEqual(items[1], { drafts: [saved.draft] });
  }).pipe(Effect.provide(layer)),
);

it.effect("tells which revisions a database put back from a copy lacks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("restored");
    const start = Layer.build(ThreadDrafts.layer).pipe(
      Effect.map((context) => Context.get(context, ThreadDrafts.ThreadDrafts)),
    );
    const historyOf = (drafts: ThreadDrafts.ThreadDrafts["Service"]) =>
      drafts.changes(0).pipe(
        Stream.runHead,
        Effect.map((item) => Option.getOrThrow(item).history!),
      );
    const isLost = (
      { newest, starts }: Effect.Success<ReturnType<typeof historyOf>>,
      revision: number,
    ) =>
      revision > newest ||
      starts.some((known) => known.newest < revision && revision < known.startedAt);

    yield* TestClock.adjust("1 hour");
    const before = yield* start;
    const kept = yield* before.put({ threadId, baseRevision: 0, edit: edit(), text: "kept" });
    const [copy] = yield* sql<{ readonly revision: number }>`SELECT * FROM fork_thread_drafts`;
    yield* TestClock.adjust("1 hour");
    const lost = yield* before.put({
      threadId,
      baseRevision: kept.draft.revision,
      edit: edit(),
      text: "kept and lost",
    });
    assert.isFalse(isLost(yield* historyOf(before), lost.draft.revision));

    yield* sql`UPDATE fork_thread_drafts SET text = 'kept', revision = ${copy!.revision}`;
    yield* TestClock.adjust("1 hour");
    const after = yield* start;
    const next = yield* after.put({
      threadId,
      baseRevision: kept.draft.revision,
      edit: edit(),
      text: "kept and new",
    });
    assert.isTrue(next.accepted);
    const stale = yield* after.put({
      threadId,
      baseRevision: lost.draft.revision,
      edit: edit(),
      text: "kept and lost!",
    });
    // Two more starts, one with nothing saved since: what was lost stays named.
    yield* start;
    const last = yield* start;
    for (const history of [yield* historyOf(after), stale.history!, yield* historyOf(last)]) {
      assert.isFalse(isLost(history, kept.draft.revision));
      assert.isTrue(isLost(history, lost.draft.revision));
      assert.isFalse(isLost(history, next.draft.revision));
    }
    assert.lengthOf((yield* historyOf(last)).starts, 3);

    // As when the thread with the newest draft is deleted.
    yield* sql`DELETE FROM fork_thread_drafts`;
    const emptied = yield* start;
    const { starts } = yield* historyOf(emptied);
    const { startedAt } = yield* emptied.put({
      threadId,
      baseRevision: 0,
      edit: edit(),
      text: "after",
    });
    assert.strictEqual(starts.at(-1)?.startedAt, startedAt);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("drops drafts of deleted threads and long empty ones when the server starts", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Later than the time below which an empty draft is dropped.
    yield* TestClock.adjust("60 days");
    const start = Layer.build(ThreadDrafts.layer);
    yield* start;
    const recent = 59 * 24 * 60 * 60 * 1_000;
    for (const [id, revision, text] of [
      ["deleted", recent, "text"],
      ["long-empty", 1, ""],
      ["just-sent", recent + 1, ""],
      ["old-text", 2, "text"],
    ] as const) {
      yield* sql`
        INSERT INTO fork_thread_drafts (thread_id, revision, text, edits_json)
        VALUES (${id}, ${revision}, ${text}, '[]')
      `;
    }
    const at = "long ago";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, deleted_at, payload_json
      ) VALUES (
        'deleted', 'project', 'deleted', 'codex', 'full-access', 'default',
        ${at}, ${at}, ${at}, '{}'
      )
    `;
    yield* start;
    const rows = yield* sql<{ readonly id: string }>`
      SELECT thread_id AS id FROM fork_thread_drafts ORDER BY thread_id
    `;
    assert.deepStrictEqual(
      rows.map(({ id }) => id),
      ["just-sent", "old-text"],
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
