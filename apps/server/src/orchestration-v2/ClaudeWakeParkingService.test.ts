// oxlint-disable effecttsgo/global-date -- local calendar times for cron.
import { assert, it } from "@effect/vitest";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterWakeThread } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ClaudeWakeParkingService from "./ClaudeWakeParkingService.ts";

const MINUTE = 60_000;
const NOW = new Date(2026, 5, 15, 10, 0).getTime();

type Offer = ProviderContinuationRequests.ProviderContinuationRequest;

// The delivery loop is a forked fiber: a clock move lets it run up to its next sleep.
const advance = (ms: number) => TestClock.adjust(ms);
const settle = advance(0);

const parkedRowCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM claude_parked_wakes`;
  return Number(rows[0]?.n ?? 0);
}).pipe(Effect.orDie);

const thread = (
  wakes: ProviderAdapterWakeThread["wakes"],
  lastWakeupCallAtMs: number | null = null,
): ProviderAdapterWakeThread => ({
  threadId: ThreadId.make("thread-wake-service"),
  providerThreadId: ProviderThreadId.make("provider-thread-wake-service"),
  nativeSessionId: "session-a",
  wakes,
  lastWakeupCallAtMs,
});

const route = (nativeSessionId: string) => ({
  threadId: ThreadId.make("thread-wake-service"),
  providerThreadId: ProviderThreadId.make("provider-thread-wake-service"),
  nativeSessionId,
});

const cronJob = (jobId: string, cron: string, recurring: boolean, dueAtMs: number | null) => ({
  kind: "cron" as const,
  jobId,
  cron,
  prompt: `job ${jobId}`,
  recurring,
  createdAtMs: NOW - MINUTE,
  dueAtMs,
});

const loopWakeup = (dueAtMs: number, toolUseId = "toolu_1") => ({
  kind: "wakeup" as const,
  toolUseId,
  dueAtMs,
  prompt: "<<autonomous-loop-dynamic>>",
});

/** Runs `body` with the service built over the in-memory database. */
const withService = <A, E>(
  body: (input: {
    readonly service: ClaudeWakeParkingService.ClaudeWakeParking["Service"];
    readonly offers: Ref.Ref<ReadonlyArray<Offer>>;
  }) => Effect.Effect<A, E, SqlClient.SqlClient>,
  acknowledge = true,
) =>
  Effect.gen(function* () {
    const offers = yield* Ref.make<ReadonlyArray<Offer>>([]);
    const continuationLayer = Layer.succeed(
      ProviderContinuationRequests.ProviderContinuationRequests,
      {
        offer: (request) =>
          Ref.update(offers, (seen) => [...seen, request]).pipe(
            Effect.andThen(acknowledge ? (request.onProcessed?.() ?? Effect.void) : Effect.void),
          ),
        take: Effect.never,
      },
    );
    return yield* Effect.gen(function* () {
      const service = yield* ClaudeWakeParkingService.ClaudeWakeParking;
      yield* settle;
      return yield* body({ service, offers });
    }).pipe(Effect.provide(ClaudeWakeParkingService.layer.pipe(Layer.provide(continuationLayer))));
  });

it.effect("reoffers a wake lost with the queue until its dispatch is acknowledged", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const first = yield* withService(
      ({ service, offers }) =>
        Effect.gen(function* () {
          yield* service.parkOrphaned(thread([loopWakeup(NOW)]));
          yield* settle;
          const sent = yield* Ref.get(offers);
          assert.lengthOf(sent, 1);
          const attempt = sent[0]!;
          yield* advance(MINUTE);
          assert.lengthOf(yield* Ref.get(offers), 1);
          if (attempt.onDispatchFailed) yield* attempt.onDispatchFailed({ refused: false });
          yield* advance(MINUTE);
          const retry = yield* Ref.get(offers);
          assert.lengthOf(retry, 2);
          assert.equal(retry[1]?.messageId, attempt.messageId);
          return attempt;
        }),
      false,
    );
    yield* withService(({ offers }) =>
      Effect.gen(function* () {
        const replay = yield* Ref.get(offers);
        assert.lengthOf(replay, 1);
        assert.isDefined(first.messageId);
        assert.equal(replay[0]?.messageId, first.messageId);
        assert.equal(replay[0]?.detail, "/loop");
      }),
    );
    yield* withService(({ offers }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* Ref.get(offers), []);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("offers a refused wake as a new attempt, and gives it up after three", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(
      ({ service, offers }) =>
        Effect.gen(function* () {
          const last = Ref.get(offers).pipe(Effect.map((seen) => seen[seen.length - 1]!));
          const fail = (refused: boolean) =>
            Effect.gen(function* () {
              yield* (yield* last).onDispatchFailed?.({ refused }) ?? Effect.void;
              yield* advance(MINUTE);
            });
          yield* service.parkOrphaned(thread([loopWakeup(NOW)]));
          yield* settle;
          const seen = [(yield* last).refusals];
          // The first failure may follow a commit: the same command is tried again.
          for (const refused of [false, true, false, true]) {
            yield* fail(refused);
            seen.push((yield* last).refusals);
          }
          assert.deepEqual(seen, [0, 0, 1, 1, 2]);
          assert.lengthOf(new Set((yield* Ref.get(offers)).map((offer) => offer.messageId)), 1);
          yield* fail(true);
          yield* advance(60 * MINUTE);
          assert.lengthOf(yield* Ref.get(offers), 5);
        }),
      false,
    );
    yield* withService(({ offers }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* Ref.get(offers), []);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("offers a refused wake again only after its pause, whatever another thread parks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(
      ({ service, offers }) =>
        Effect.gen(function* () {
          yield* service.parkOrphaned(thread([loopWakeup(NOW)]));
          yield* settle;
          const refused = (yield* Ref.get(offers))[0]!;
          yield* refused.onDispatchFailed?.({ refused: true }) ?? Effect.void;
          yield* service.parkOrphaned({
            ...thread([loopWakeup(NOW, "toolu_2")]),
            threadId: ThreadId.make("thread-other"),
          });
          yield* settle;
          const threads = Ref.get(offers).pipe(
            Effect.map((seen) => seen.map((offer) => String(offer.threadId))),
          );
          assert.deepEqual(yield* threads, ["thread-wake-service", "thread-other"]);
          yield* advance(MINUTE);
          assert.deepEqual(yield* threads, [
            "thread-wake-service",
            "thread-other",
            "thread-wake-service",
          ]);
        }),
      false,
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("hands a resumed session its jobs even when pending wakeups cannot be read", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([
          thread([cronJob("later", "30 10 15 6 *", false, NOW + 30 * MINUTE)]),
        ]);
        yield* settle;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE claude_wake_deliveries`.pipe(Effect.orDie);
        const adopted = yield* service.processStarted(route("session-a"));
        assert.equal(yield* parkedRowCount, 0);
        assert.deepEqual(
          adopted.map((row) => row.jobId),
          ["later"],
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("sends a parked wakeup once, as one Scheduled wakeup message, when it is due", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        const parkedNow = yield* service.parkBeforeRelease([
          thread([loopWakeup(NOW + 30 * MINUTE)]),
        ]);
        assert.lengthOf(parkedNow, 1);
        assert.equal(yield* parkedRowCount, 1);
        yield* advance(30 * MINUTE - 1_000);
        assert.deepEqual(yield* Ref.get(offers), []);
        yield* advance(1_000);
        const sent = yield* Ref.get(offers);
        assert.equal(sent.length, 1);
        assert.equal(sent[0]?.threadId, "thread-wake-service");
        assert.equal(sent[0]?.providerThreadId, "provider-thread-wake-service");
        assert.equal(sent[0]?.detail, "/loop");
        assert.equal(sent[0]?.delivery, "message_text");
        assert.equal(sent[0]?.notification?.summary, "Scheduled wakeup");
        assert.equal(yield* parkedRowCount, 0);
        yield* advance(60 * MINUTE);
        assert.equal((yield* Ref.get(offers)).length, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("hands a resumed session its scheduled jobs and still sends its ScheduleWakeup", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([
          thread([
            loopWakeup(NOW + 40 * MINUTE),
            {
              kind: "cron",
              jobId: "1a2b3c4d",
              cron: "30 10 15 6 *",
              prompt: "say PING",
              recurring: false,
              createdAtMs: NOW - MINUTE,
              dueAtMs: NOW + 30 * MINUTE,
            },
          ]),
        ]);
        assert.equal(yield* parkedRowCount, 2);
        const adopted = yield* service.processStarted(route("session-a"));
        assert.deepEqual(
          adopted.map((row) => row.jobId),
          ["1a2b3c4d"],
        );
        assert.equal(yield* parkedRowCount, 1);
        // The resumed process fires the job itself: T3 stays silent at its due time.
        yield* advance(30 * MINUTE);
        assert.deepEqual(yield* Ref.get(offers), []);
        // A resume does not restore a ScheduleWakeup, so T3 sends it.
        yield* advance(10 * MINUTE);
        assert.deepEqual(
          (yield* Ref.get(offers)).map((offer) => offer.detail),
          ["/loop"],
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps an unfired timer that came due during shutdown", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.stopDelivery;
        yield* service.parkBeforeRelease([
          thread([loopWakeup(NOW)]),
          {
            ...thread([loopWakeup(NOW - 1_000, "other")]),
            threadId: ThreadId.make("other"),
            nativeSessionId: "session-b",
          },
        ]);
      }),
    );
    yield* withService(({ offers }) =>
      Effect.gen(function* () {
        assert.deepEqual((yield* Ref.get(offers)).map((offer) => offer.threadId).sort(), [
          "other",
          "thread-wake-service",
        ]);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("leaves a wakeup due during a shutdown to the next server", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.stopDelivery;
        yield* service.parkBeforeRelease([thread([{ ...loopWakeup(NOW), firing: true }])]);
        yield* settle;
        assert.deepEqual(yield* Ref.get(offers), []);
      }),
    );
    yield* withService(({ offers }) =>
      Effect.gen(function* () {
        assert.equal((yield* Ref.get(offers)).length, 1);
        assert.equal(yield* parkedRowCount, 0);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("skips a parked wakeup that the thread's live process replaced", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([thread([loopWakeup(NOW + 30 * MINUTE)])]);
        yield* service.setLiveWakeProbe((threadId) =>
          Effect.succeed(
            threadId === "thread-wake-service"
              ? thread([loopWakeup(NOW + 50 * MINUTE, "toolu_2")], NOW + MINUTE)
              : null,
          ),
        );
        yield* advance(30 * MINUTE);
        assert.deepEqual(yield* Ref.get(offers), []);
        assert.equal(yield* parkedRowCount, 0);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("sends a parked wakeup when the live process scheduled nothing since", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([thread([loopWakeup(NOW + 30 * MINUTE)])]);
        // The live process last called ScheduleWakeup before this one was parked.
        yield* service.setLiveWakeProbe(() => Effect.succeed(thread([], NOW - MINUTE)));
        yield* advance(30 * MINUTE);
        assert.equal((yield* Ref.get(offers)).length, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("drops a parked wakeup a later process replaced when that process is parked", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([thread([loopWakeup(NOW + 30 * MINUTE)])]);
        yield* advance(MINUTE);
        yield* service.parkBeforeRelease([
          thread([loopWakeup(NOW + 60 * MINUTE, "toolu_2")], NOW + MINUTE),
        ]);
        assert.equal(yield* parkedRowCount, 1);
        yield* advance(60 * MINUTE);
        assert.equal((yield* Ref.get(offers)).length, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("drops a parked wakeup that a process kept across a restart replaced", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([thread([loopWakeup(NOW + 30 * MINUTE)])]);
        yield* advance(MINUTE);
        // Shutdown with the new process mid-turn: it keeps its own wakeup, nothing is parked.
        yield* service.dropSuperseded([
          thread([loopWakeup(NOW + 50 * MINUTE, "toolu_2")], NOW + MINUTE),
        ]);
        assert.equal(yield* parkedRowCount, 0);
        yield* advance(60 * MINUTE);
        assert.deepEqual(yield* Ref.get(offers), []);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("removes a due row this build cannot read and goes on delivering", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO claude_parked_wakes (
            wake_id, thread_id, provider_thread_id, native_session_id, kind,
            job_id, cron, prompt, recurring, created_at_ms, due_at_ms, parked_at_ms
          ) VALUES (
            'future-row', 'thread-wake-service', 'provider-thread-wake-service', 'session-a',
            'future', NULL, NULL, 'p', 0, ${NOW}, ${NOW + MINUTE}, ${NOW}
          )
        `.pipe(Effect.orDie);
        yield* service.parkBeforeRelease([thread([loopWakeup(NOW + 30 * MINUTE)])]);
        yield* advance(MINUTE);
        assert.equal(yield* parkedRowCount, 1);
        yield* advance(29 * MINUTE);
        assert.equal((yield* Ref.get(offers)).length, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("sends a recurring job at each due time", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([
          thread([
            {
              kind: "cron",
              jobId: "0a1b2c3d",
              cron: "*/15 * * * *",
              prompt: "check the queue",
              recurring: true,
              createdAtMs: NOW - MINUTE,
              dueAtMs: null,
            },
          ]),
        ]);
        yield* advance(15 * MINUTE);
        yield* advance(15 * MINUTE);
        assert.deepEqual(
          (yield* Ref.get(offers)).map((offer) => offer.detail),
          ["check the queue", "check the queue"],
        );
        assert.equal(yield* parkedRowCount, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps parked wakeups across a restart, and sends one found overdue at once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service }) =>
      service.parkBeforeRelease([
        thread([loopWakeup(NOW + 30 * MINUTE)]),
        {
          ...thread([loopWakeup(NOW + 300 * MINUTE, "toolu_y")]),
          threadId: ThreadId.make("thread-later"),
        },
      ]),
    );
    // The server is down for hours past the first wakeup's due time.
    yield* TestClock.setTime(NOW + 240 * MINUTE);
    yield* withService(({ offers }) =>
      Effect.gen(function* () {
        assert.deepEqual(
          (yield* Ref.get(offers)).map((offer) => offer.threadId),
          ["thread-wake-service"],
        );
        assert.equal(yield* parkedRowCount, 1);
        yield* advance(60 * MINUTE);
        assert.deepEqual(
          (yield* Ref.get(offers)).map((offer) => offer.threadId),
          ["thread-wake-service", "thread-later"],
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("sends a recurring job that missed several matches once, then at its next match", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service }) =>
      service.parkBeforeRelease([thread([cronJob("0a1b2c3d", "*/15 * * * *", true, null)])]),
    );
    yield* TestClock.setTime(NOW + 127 * MINUTE);
    yield* withService(({ offers }) =>
      Effect.gen(function* () {
        assert.equal((yield* Ref.get(offers)).length, 1);
        yield* advance(7 * MINUTE);
        assert.equal((yield* Ref.get(offers)).length, 1);
        yield* advance(MINUTE);
        assert.equal((yield* Ref.get(offers)).length, 2);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("parks the wakeups of a process ended in a live session, an overdue one due now", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkOrphaned(thread([loopWakeup(NOW - MINUTE)]));
        yield* settle;
        assert.deepEqual(
          (yield* Ref.get(offers)).map((offer) => offer.detail),
          ["/loop"],
        );
        yield* service.parkOrphaned(thread([loopWakeup(NOW + 2 * MINUTE, "toolu_2")]));
        assert.equal(yield* parkedRowCount, 1);
        yield* advance(2 * MINUTE);
        assert.equal((yield* Ref.get(offers)).length, 2);
        assert.equal(yield* parkedRowCount, 0);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("adopts only the started session's jobs, and sends what its resume skips", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        // Rows written behind the delivery loop's back: due, and not yet sent.
        const sql = yield* SqlClient.SqlClient;
        const insert = (wakeId: string, session: string, jobId: string, recurring: number) => sql`
          INSERT INTO claude_parked_wakes (
            wake_id, thread_id, provider_thread_id, native_session_id, kind,
            job_id, cron, prompt, recurring, created_at_ms, due_at_ms, parked_at_ms
          ) VALUES (
            ${wakeId}, 'thread-wake-service', 'provider-thread-wake-service', ${session},
            'cron', ${jobId}, '*/15 * * * *', ${`job ${jobId}`}, ${recurring},
            ${NOW - 30 * MINUTE}, ${NOW - MINUTE}, ${NOW - 30 * MINUTE}
          )
        `;
        yield* insert("session-a:cron:recur", "session-a", "recur", 1).pipe(Effect.orDie);
        yield* insert("session-a:cron:once", "session-a", "once", 0).pipe(Effect.orDie);
        yield* insert("session-b:cron:other", "session-b", "other", 1).pipe(Effect.orDie);
        // A fresh process of another session takes none of them.
        assert.deepEqual(yield* service.processStarted(route("session-c")), []);
        assert.deepEqual(yield* Ref.get(offers), []);
        const adopted = yield* service.processStarted(route("session-a"));
        assert.deepEqual(
          adopted.map((row) => row.jobId),
          ["recur"],
        );
        // The recurring match passed with no process: sent once by the adopt.
        assert.deepEqual(
          (yield* Ref.get(offers)).map((offer) => offer.detail),
          ["job recur"],
        );
        // The due one-shot, which a resume drops, stays parked and is sent.
        yield* settle;
        assert.deepEqual((yield* Ref.get(offers)).map((offer) => offer.detail).sort(), [
          "job once",
          "job other",
          "job recur",
        ]);
        assert.equal(yield* parkedRowCount, 1);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("sends a recurring job and two one-offs due in the same minute, each once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(({ service, offers }) =>
      Effect.gen(function* () {
        yield* service.parkBeforeRelease([
          thread([
            cronJob("0a1b2c3d", "*/15 * * * *", true, null),
            cronJob("4e5f6a7b", "15 10 * * *", false, NOW + 15 * MINUTE),
            loopWakeup(NOW + 15 * MINUTE),
          ]),
        ]);
        assert.equal(yield* parkedRowCount, 3);
        yield* advance(15 * MINUTE);
        const sent = yield* Ref.get(offers);
        assert.deepEqual(sent.map((offer) => offer.detail).sort(), [
          "/loop",
          "job 0a1b2c3d",
          "job 4e5f6a7b",
        ]);
        assert.equal(new Set(sent.map((offer) => offer.messageId)).size, 3);
        assert.equal(yield* parkedRowCount, 1);
        yield* advance(15 * MINUTE);
        assert.deepEqual(
          (yield* Ref.get(offers)).slice(3).map((offer) => offer.detail),
          ["job 0a1b2c3d"],
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("sends no overlapping wake twice when the first one's turn resumes the session", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* withService(
      ({ service, offers }) =>
        Effect.gen(function* () {
          yield* service.parkBeforeRelease([
            thread([
              cronJob("0a1b2c3d", "*/15 * * * *", true, null),
              loopWakeup(NOW + 15 * MINUTE),
            ]),
          ]);
          yield* advance(15 * MINUTE);
          const sent = yield* Ref.get(offers);
          assert.lengthOf(sent, 2);
          // The first wake's turn starts a process, which takes the recurring job's next match.
          const adopted = yield* service.processStarted(route("session-a"));
          assert.deepEqual(
            adopted.map((row) => [row.jobId, row.dueAtMs]),
            [["0a1b2c3d", NOW + 30 * MINUTE]],
          );
          yield* sent[0]!.onProcessed?.() ?? Effect.void;
          yield* advance(5 * MINUTE);
          assert.lengthOf(yield* Ref.get(offers), 2);
          yield* sent[1]!.onProcessed?.() ?? Effect.void;
          yield* advance(30 * MINUTE);
          assert.lengthOf(yield* Ref.get(offers), 2);
          assert.equal(yield* parkedRowCount, 0);
        }),
      false,
    );
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);
