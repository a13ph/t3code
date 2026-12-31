/**
 * Keeps Claude Code's wakeups alive after the process that scheduled them ends: parks them in
 * `claude_parked_wakes`, sends each due one as a message, and hands a resumed session back its
 * jobs. Never touches Claude Code's own files.
 */
import { MessageId, ProviderDriverKind, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as Parking from "./ClaudeWakeParking.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
/** The pause after a failed delivery pass, and between two offers of one wakeup. */
const DELIVERY_RETRY_MS = 60_000;
/** The delivery loop wakes at least this often, so a clock jump cannot strand a row. */
const DELIVERY_MAX_SLEEP_MS = 60 * 60_000;
/** A wakeup refused this often, each time under a new command, is given up. */
const MAX_REFUSALS = 3;

class ClaudeWakeParkingError extends Schema.TaggedError<ClaudeWakeParkingError>()(
  "ClaudeWakeParkingError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** What the live process of a thread holds now; null when no process runs for it. */
type LiveWakeProbe = (
  threadId: string,
) => Effect.Effect<ProviderAdapter.ProviderAdapterWakeThread | null>;

/** Every operation logs its failure instead of failing: a release must go on without it. */
export class ClaudeWakeParking extends Context.Service<
  ClaudeWakeParking,
  {
    /** The processes of these threads end now. Returns the wakeups T3 took over from them. */
    readonly parkBeforeRelease: (
      threads: ReadonlyArray<ProviderAdapter.ProviderAdapterWakeThread>,
    ) => Effect.Effect<ReadonlyArray<Parking.ParkedWake>>;
    /**
     * These processes live on past a server restart: park nothing, but drop the parked wakeups
     * they replaced, since the next server cannot see that.
     */
    readonly dropSuperseded: (
      threads: ReadonlyArray<ProviderAdapter.ProviderAdapterWakeThread>,
    ) => Effect.Effect<void>;
    /** A process ended while its session stays open: an overdue wakeup is sent at once. */
    readonly parkOrphaned: (
      thread: ProviderAdapter.ProviderAdapterWakeThread,
    ) => Effect.Effect<void>;
    /**
     * A process resumes this native session and restores its scheduled jobs. Returns those jobs,
     * which leave the table. Parked ScheduleWakeup calls stay, and so does a one-shot already due:
     * the resume drops both.
     */
    readonly processStarted: (
      route: ProviderAdapter.ProviderAdapterWakeRoute,
    ) => Effect.Effect<ReadonlyArray<Parking.ParkedWake>>;
    /** Lets delivery skip a parked wakeup that a live process replaced. */
    readonly setLiveWakeProbe: (probe: LiveWakeProbe) => Effect.Effect<void>;
    /** The server shuts down: a due wakeup stays parked for the next one. */
    readonly stopDelivery: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ClaudeWakeParkingService/ClaudeWakeParking") {}

/** Not a numbered migration: this table belongs to no upstream schema version. */
const ensureTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS claude_parked_wakes (
      wake_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      job_id TEXT,
      cron TEXT,
      prompt TEXT NOT NULL,
      recurring INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      due_at_ms INTEGER NOT NULL,
      parked_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS claude_parked_wakes_due_idx
    ON claude_parked_wakes(due_at_ms)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS claude_wake_deliveries (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      prompt TEXT NOT NULL
    )
  `;
});

const logFailure = (operation: string) => (error: ClaudeWakeParkingError) =>
  Effect.logWarning(`orchestration-v2.claude-wake.${operation}-failed`, {
    detail: error.detail,
    cause: error.cause,
  });

export const layer = Layer.effect(
  ClaudeWakeParking,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const continuations = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    // One writer at a time over the table.
    const lock = yield* Semaphore.make(1);
    const scheduleChanged = yield* Queue.dropping<void>(1);
    const liveProbe = yield* Ref.make<LiveWakeProbe>(() => Effect.succeed(null));
    const delivering = yield* Ref.make(true);

    const sqlError = (detail: string) => (cause: unknown) =>
      new ClaudeWakeParkingError({ detail, cause });

    // Without its table every operation below logs a failure, and wakeups end with their process.
    const tableReady = yield* ensureTable.pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logError("orchestration-v2.claude-wake.table-failed", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );

    const signal = Queue.offer(scheduleChanged, undefined).pipe(Effect.asVoid);

    const insertRows = (rows: ReadonlyArray<Parking.ParkedWake>) =>
      sql
        .withTransaction(
          Effect.forEach(
            rows,
            (row) => sql`
              INSERT OR REPLACE INTO claude_parked_wakes (
                wake_id, thread_id, provider_thread_id, native_session_id, kind,
                job_id, cron, prompt, recurring, created_at_ms, due_at_ms, parked_at_ms
              ) VALUES (
                ${row.wakeId}, ${row.threadId}, ${row.providerThreadId}, ${row.nativeSessionId},
                ${row.kind}, ${row.jobId}, ${row.cron}, ${row.prompt}, ${row.recurring ? 1 : 0},
                ${row.createdAtMs}, ${row.dueAtMs}, ${row.parkedAtMs}
              )
            `,
            { discard: true },
          ),
        )
        .pipe(Effect.mapError(sqlError("insert parked wakeups")));

    const deleteRows = (
      wakeIds: ReadonlyArray<string>,
    ): Effect.Effect<void, ClaudeWakeParkingError> =>
      wakeIds.length === 0
        ? Effect.void
        : sql`DELETE FROM claude_parked_wakes WHERE wake_id IN ${sql.in(wakeIds)}`.pipe(
            Effect.asVoid,
            Effect.mapError(sqlError("delete parked wakeups")),
          );

    const moveRow = (wakeId: string, dueAtMs: number) =>
      sql`UPDATE claude_parked_wakes SET due_at_ms = ${dueAtMs} WHERE wake_id = ${wakeId}`.pipe(
        Effect.asVoid,
        Effect.mapError(sqlError("move a recurring wakeup")),
      );

    const decodeRows = Effect.fn("ClaudeWakeParking.decodeRows")(function* (
      rows: ReadonlyArray<Parking.ParkedWakeRow>,
    ) {
      const parked: Array<Parking.ParkedWake> = [];
      for (const row of rows) {
        const decoded = Parking.parkedWakeFromRow(row);
        if (decoded === null) {
          yield* Effect.logWarning("orchestration-v2.claude-wake.unreadable-row", {
            wakeId: row.wake_id,
          });
        } else {
          parked.push(decoded);
        }
      }
      return parked as ReadonlyArray<Parking.ParkedWake>;
    });

    const rowsForThreads = (threadIds: ReadonlyArray<string>) =>
      sql<Parking.ParkedWakeRow>`
        SELECT * FROM claude_parked_wakes WHERE thread_id IN ${sql.in(threadIds)}
      `.pipe(Effect.mapError(sqlError("read parked wakeups")), Effect.flatMap(decodeRows));

    // A due row this build cannot read is removed: left in place, it would stay the earliest due
    // time and keep the delivery loop from sleeping.
    const dueRows = Effect.fn("ClaudeWakeParking.dueRows")(function* (nowMs: number) {
      const rows = yield* sql<Parking.ParkedWakeRow>`
        SELECT * FROM claude_parked_wakes WHERE due_at_ms <= ${nowMs} ORDER BY due_at_ms ASC
      `.pipe(Effect.mapError(sqlError("read due wakeups")));
      const decoded = yield* decodeRows(rows);
      const readable = new Set(decoded.map((row) => row.wakeId));
      yield* deleteRows(rows.flatMap((row) => (readable.has(row.wake_id) ? [] : [row.wake_id])));
      return decoded;
    });

    const earliestDue = sql<{ readonly due: number | null }>`
      SELECT MIN(due_at_ms) AS due FROM claude_parked_wakes
    `.pipe(
      Effect.map((rows) => {
        const due = rows[0]?.due ?? null;
        return due === null ? null : Number(due);
      }),
      Effect.mapError(sqlError("read the next due time")),
    );

    // A continuation offer lives only in memory. Move the prompt and the schedule in
    // one transaction, then reuse the same command receipt after an interrupted dispatch.
    const stage = (row: Parking.ParkedWake) => {
      const occurrence = row.recurring ? row.dueAtMs : "once";
      const messageId = `wake:${row.threadId.length}:${row.threadId}:${row.wakeId}:${occurrence}`;
      return sql`
        INSERT OR IGNORE INTO claude_wake_deliveries
          (message_id, thread_id, provider_thread_id, prompt)
        VALUES (${messageId}, ${row.threadId}, ${row.providerThreadId}, ${row.prompt})
      `.pipe(Effect.mapError(sqlError("stage wakeup")));
    };

    const inFlight = new Set<string>();
    // Kept in memory only: after a restart the recorded refusals count up again.
    const refusals = new Map<string, number>();
    const offeredAt = new Map<string, number>();
    const deleteDelivery = (messageId: string) =>
      sql`DELETE FROM claude_wake_deliveries WHERE message_id = ${messageId}`.pipe(
        Effect.mapError(sqlError("acknowledge wakeup")),
        Effect.andThen(
          Effect.sync(() => {
            refusals.delete(messageId);
            offeredAt.delete(messageId);
          }),
        ),
        Effect.catch(logFailure("acknowledge")),
      );
    const countRefusal = Effect.fn("ClaudeWakeParking.countRefusal")(function* (
      messageId: string,
      threadId: string,
    ) {
      const count = (refusals.get(messageId) ?? 0) + 1;
      refusals.set(messageId, count);
      if (count < MAX_REFUSALS) return;
      yield* Effect.logError("orchestration-v2.claude-wake.refused", { threadId, messageId });
      yield* deleteDelivery(messageId);
    });
    const offerPending = Effect.gen(function* () {
      const pending = yield* sql<{
        message_id: string;
        thread_id: string;
        provider_thread_id: string;
        prompt: string;
      }>`SELECT * FROM claude_wake_deliveries ORDER BY rowid`.pipe(
        Effect.mapError(sqlError("read pending wakeups")),
      );
      const now = yield* Clock.currentTimeMillis;
      for (const row of pending) {
        const id = row.message_id;
        if (inFlight.has(id)) continue;
        // Another thread's wakeup also starts a pass, which must not use up this one's attempts.
        const sinceOfferMs = now - (offeredAt.get(id) ?? Number.NEGATIVE_INFINITY);
        if (sinceOfferMs >= 0 && sinceOfferMs < DELIVERY_RETRY_MS) continue;
        offeredAt.set(id, now);
        inFlight.add(id);
        const release = () => Effect.sync(() => void inFlight.delete(id));
        yield* continuations
          .offer({
            threadId: ThreadId.make(row.thread_id),
            providerThreadId: ProviderThreadId.make(row.provider_thread_id),
            messageId: MessageId.make(id),
            refusals: refusals.get(id) ?? 0,
            driver: CLAUDE_DRIVER,
            detail: Parking.deliveryText(row.prompt),
            delivery: "message_text",
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "Scheduled wakeup",
            },
            onDispatchFailed: ({ refused }) =>
              (refused ? countRefusal(id, row.thread_id) : Effect.void).pipe(
                Effect.andThen(release()),
              ),
            onProcessed: () => deleteDelivery(id).pipe(Effect.andThen(release())),
          })
          .pipe(Effect.onError(release));
      }
      return pending.length > 0;
    });

    const replacedByLiveProcess = (row: Parking.ParkedWake) =>
      Ref.get(liveProbe).pipe(
        Effect.flatMap((probe) => probe(row.threadId)),
        Effect.map(
          (live) =>
            live !== null && Parking.supersededWakeups([row], live.lastWakeupCallAtMs).length > 0,
        ),
        Effect.catchCause(() => Effect.succeed(false)),
      );

    /** Sends every due row once and moves or removes it. Under the lock. */
    const deliverDue = Effect.fn("ClaudeWakeParking.deliverDue")(function* () {
      if (!(yield* Ref.get(delivering))) return;
      const now = yield* Clock.currentTimeMillis;
      for (const row of yield* dueRows(now)) {
        if (yield* replacedByLiveProcess(row)) {
          yield* deleteRows([row.wakeId]);
          yield* Effect.logInfo("orchestration-v2.claude-wake.superseded", {
            threadId: row.threadId,
            wakeId: row.wakeId,
          });
          continue;
        }
        const nextDueAtMs = Parking.nextDueAfterDelivery(row, now);
        yield* sql
          .withTransaction(
            stage(row).pipe(
              Effect.andThen(
                nextDueAtMs === null ? deleteRows([row.wakeId]) : moveRow(row.wakeId, nextDueAtMs),
              ),
            ),
          )
          .pipe(Effect.mapError(sqlError("transfer wakeup")));
        yield* Effect.logInfo("orchestration-v2.claude-wake.staged", {
          threadId: row.threadId,
          wakeId: row.wakeId,
          dueAtMs: row.dueAtMs,
        });
      }
    });

    /** Delivers what is due and returns how long to sleep. */
    const deliveryPass = Effect.gen(function* () {
      yield* deliverDue();
      if (!(yield* Ref.get(delivering))) return DELIVERY_MAX_SLEEP_MS;
      const maxSleep = (yield* offerPending) ? DELIVERY_RETRY_MS : DELIVERY_MAX_SLEEP_MS;
      const next = yield* earliestDue;
      if (next === null) return maxSleep;
      const now = yield* Clock.currentTimeMillis;
      return Math.min(Math.max(0, next - now), maxSleep);
    }).pipe(
      lock.withPermits(1),
      // Any failure but an interrupt, a defect included, retries later: the loop must not end.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("orchestration-v2.claude-wake.delivery-failed", { cause }).pipe(
            Effect.as(DELIVERY_RETRY_MS),
          ),
      ),
    );

    if (tableReady) {
      // Rows outlive a restart: the first pass sends what came due while the server was down.
      yield* deliveryPass.pipe(
        Effect.flatMap((sleepMs) =>
          Effect.race(Effect.sleep(Duration.millis(sleepMs)), Queue.take(scheduleChanged)),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
    }

    /**
     * A wakeup parked from an earlier process of these threads that a later process replaced or
     * stopped goes now, sent or not. Under the lock.
     */
    const deleteSuperseded = Effect.fn("ClaudeWakeParking.deleteSuperseded")(function* (
      threads: ReadonlyArray<ProviderAdapter.ProviderAdapterWakeThread>,
    ) {
      const existing = yield* rowsForThreads(threads.map((thread) => String(thread.threadId)));
      const superseded = threads.flatMap((thread) =>
        Parking.supersededWakeups(
          existing.filter((row) => row.threadId === String(thread.threadId)),
          thread.lastWakeupCallAtMs,
        ),
      );
      yield* deleteRows(superseded.map((row) => row.wakeId));
    });

    const park = Effect.fn("ClaudeWakeParking.park")(function* (
      threads: ReadonlyArray<ProviderAdapter.ProviderAdapterWakeThread>,
      sendOverdue: boolean,
    ) {
      if (threads.length === 0) return [];
      const plan = Parking.planPark({
        threads,
        nowMs: yield* Clock.currentTimeMillis,
        // Once delivery stops, a timer can pass its deadline before its process is
        // released. Completed one-shots have already left the tracker.
        sendOverdue: sendOverdue || !(yield* Ref.get(delivering)),
      });
      if (plan.unreadableJobIds.length > 0) {
        yield* Effect.logWarning("orchestration-v2.claude-wake.unreadable-schedule", {
          jobIds: plan.unreadableJobIds,
        });
      }
      yield* deleteSuperseded(threads).pipe(
        Effect.andThen(plan.rows.length === 0 ? Effect.void : insertRows(plan.rows)),
        lock.withPermits(1),
      );
      if (plan.rows.length > 0) {
        yield* Effect.logInfo("orchestration-v2.claude-wake.parked", {
          threadIds: [...new Set(plan.rows.map((row) => row.threadId))],
          count: plan.rows.length,
        });
        yield* signal;
      }
      return plan.rows;
    });

    return ClaudeWakeParking.of({
      parkBeforeRelease: Effect.fn("ClaudeWakeParking.parkBeforeRelease")(
        (threads: ReadonlyArray<ProviderAdapter.ProviderAdapterWakeThread>) =>
          park(threads, false).pipe(
            Effect.catch((error) => logFailure("park")(error).pipe(Effect.as([]))),
          ),
      ),
      dropSuperseded: Effect.fn("ClaudeWakeParking.dropSuperseded")(
        (threads: ReadonlyArray<ProviderAdapter.ProviderAdapterWakeThread>) =>
          threads.length === 0
            ? Effect.void
            : deleteSuperseded(threads).pipe(
                lock.withPermits(1),
                Effect.catch(logFailure("drop-superseded")),
              ),
      ),
      parkOrphaned: Effect.fn("ClaudeWakeParking.parkOrphaned")(
        (thread: ProviderAdapter.ProviderAdapterWakeThread) =>
          park([thread], true).pipe(Effect.asVoid, Effect.catch(logFailure("park-orphans"))),
      ),
      processStarted: Effect.fn("ClaudeWakeParking.processStarted")(
        function* (route: ProviderAdapter.ProviderAdapterWakeRoute) {
          const now = yield* Clock.currentTimeMillis;
          const jobs = (yield* rowsForThreads([String(route.threadId)])).filter(
            (row) =>
              row.kind === "cron" &&
              row.nativeSessionId === route.nativeSessionId &&
              (row.recurring || row.dueAtMs > now),
          );
          if (jobs.length === 0) return jobs;
          // The resume skips a recurring match that passed while no process ran.
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                for (const row of jobs) {
                  if (row.dueAtMs <= now) yield* stage(row);
                }
                yield* deleteRows(jobs.map((row) => row.wakeId));
              }),
            )
            .pipe(Effect.mapError(sqlError("transfer resumed jobs")));
          // The jobs have left the table: a failure here must not hide them from the caller.
          // The delivery loop offers again what is still staged.
          if (yield* Ref.get(delivering)) {
            yield* offerPending.pipe(Effect.catch(logFailure("offer")));
          }
          yield* Effect.logInfo("orchestration-v2.claude-wake.adopted", {
            threadId: String(route.threadId),
            count: jobs.length,
          });
          yield* signal;
          return jobs;
        },
        (effect) =>
          effect.pipe(
            lock.withPermits(1),
            Effect.catch((error) => logFailure("adopt")(error).pipe(Effect.as([]))),
          ),
      ),
      setLiveWakeProbe: Effect.fn("ClaudeWakeParking.setLiveWakeProbe")((probe: LiveWakeProbe) =>
        Ref.set(liveProbe, probe),
      ),
      stopDelivery: Ref.set(delivering, false).pipe(lock.withPermits(1)),
    });
  }),
);
