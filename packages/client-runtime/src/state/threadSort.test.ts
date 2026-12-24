import * as DateTime from "effect/DateTime";
import { RunId, RuntimeRequestId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeSortKeys,
  activeThreadSortKey,
  generateSpreadPinOrderKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortActiveThreadsByOrderKey,
  sortSettledThreads,
  sortThreads,
  type SettledThreadTimestampInput,
  type ThreadSortInput,
} from "./threadSort.ts";
import {
  isWorkThreadTitle,
  resolveThreadWaitingSinceMs,
  sortWaitingOnUserFirst,
  WAITING_FIRST_CACHE_WINDOW_MS,
  type WaitingFirstSortInput,
} from "./threadWaitingFirst.ts";

type TestThread = { readonly id: string } & ThreadSortInput;

function makeThread(overrides: Partial<TestThread> = {}): TestThread {
  return {
    id: "thread-1",
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    messages: [],
    latestUserMessageAt: null,
    ...overrides,
  };
}

describe("resolveSettledThreadTimestamp", () => {
  it("prefers the persisted settlement stamp over later activity", () => {
    expect(
      resolveSettledThreadTimestamp({
        settledAt: "2026-03-09T10:00:00.000Z",
        latestUserMessageAt: "2026-03-09T11:00:00.000Z",
        latestRun: null,
        updatedAt: "2026-03-09T12:00:00.000Z",
      }),
    ).toBe("2026-03-09T10:00:00.000Z");
  });
});

describe("sortSettledThreads", () => {
  const settled = (input: {
    id: string;
    settledAt?: string | null;
    latestUserMessageAt?: string | null;
    latestRun?: SettledThreadTimestampInput["latestRun"];
    updatedAt?: string;
  }) => ({
    id: input.id,
    settledAt: input.settledAt ?? null,
    latestUserMessageAt: input.latestUserMessageAt ?? null,
    latestRun: input.latestRun ?? null,
    updatedAt: input.updatedAt ?? "2026-03-09T09:00:00.000Z",
  });

  it("counts a turn completion as activity for auto-settled threads", () => {
    const sorted = sortSettledThreads([
      settled({ id: "message-only", latestUserMessageAt: "2026-03-09T10:04:00.000Z" }),
      settled({
        id: "completed-later",
        latestUserMessageAt: "2026-03-09T10:00:00.000Z",
        latestRun: {
          runId: RunId.make("run-1"),
          status: "completed",
          assistantMessageId: null,
          requestedAt: "2026-03-09T10:00:00.000Z",
          startedAt: "2026-03-09T10:00:00.000Z",
          completedAt: "2026-03-09T10:30:00.000Z",
        },
      }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual(["completed-later", "message-only"]);
  });
});

describe("sortThreads", () => {
  it.each(["updated_at"] as const)(
    "preserves references, input order and descending id ties for %s",
    (sortOrder) => {
      const threads = Object.freeze([
        makeThread({ id: "a" }),
        makeThread({ id: "z" }),
        makeThread({ id: "invalid-a", createdAt: "invalid", updatedAt: "invalid" }),
        makeThread({ id: "invalid-z", createdAt: "invalid", updatedAt: "invalid" }),
      ]);
      const sorted = sortThreads(threads, sortOrder);
      expect(sorted).toEqual([threads[1], threads[0], threads[3], threads[2]]);
      expect(sorted[0]).toBe(threads[1]);
      expect(threads[0]?.id).toBe("a");
    },
  );

  it("orders last user message by what the user wrote, not agent messages in the user role", () => {
    const sorted = sortThreads(
      [
        makeThread({
          id: "agent-posted",
          latestUserAuthoredMessageAt: "2026-03-09T10:00:00.000Z",
          latestUserMessageAt: "2026-03-09T10:30:00.000Z",
        }),
        makeThread({
          id: "user-wrote",
          latestUserAuthoredMessageAt: "2026-03-09T10:10:00.000Z",
          latestUserMessageAt: "2026-03-09T10:10:00.000Z",
        }),
      ],
      "updated_at",
    );

    expect(sorted.map((thread) => thread.id)).toEqual(["user-wrote", "agent-posted"]);
  });
});

describe("planPinnedReorder with hidden rows", () => {
  it("materializes keyless rows without overwriting hidden slots", () => {
    const reserved = generateSpreadPinOrderKeys(6);
    const keysById = new Map<string, string | null>([
      ["a", null],
      ["b", null],
      ["c", null],
      ...reserved.map((key, i) => [`hidden-${i}`, key] as const),
    ]);
    const assignments = planPinnedReorder({ orderedIds: ["c", "a", "b"], keysById, movedId: "c" });
    expect(assignments.map(({ id }) => id)).toEqual(["c", "a", "b"]);
    const keys = assignments.map(({ orderKey }) => orderKey);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => !reserved.includes(key))).toBe(true);
  });
});

describe("generateSpreadPinOrderKeys", () => {
  it.each([1, 676])("leaves unique, insertable keys for %i threads", (count) => {
    const keys = generateSpreadPinOrderKeys(count);
    expect(keys).toHaveLength(count);
    expect(new Set(keys).size).toBe(count);
    expect([...keys].sort()).toEqual(keys);
    for (let index = 0; index < keys.length; index += 1) {
      const before = keys[index - 1] ?? null;
      const after = keys[index]!;
      expect(after).toMatch(/^[a-z]*[b-z]$/);
      const between = pinOrderKeyBetween(before, after);
      expect(between).not.toBeNull();
      expect(between! < after).toBe(true);
      if (before !== null) expect(between! > before).toBe(true);
    }
  });
});

describe("sortActiveThreadsByOrderKey", () => {
  it("keeps new and reopened threads ahead of the saved order", () => {
    const sorted = sortActiveThreadsByOrderKey([
      {
        id: "arranged-first",
        createdAt: "2026-03-09T09:00:00.000Z",
        activeOrderKey: "f",
      },
      {
        id: "new",
        createdAt: "2026-03-09T11:00:00.000Z",
        activeOrderKey: null,
      },
      {
        id: "arranged-last",
        createdAt: "2026-03-09T12:00:00.000Z",
        unsettledAt: "2026-03-09T13:00:00.000Z",
        activeOrderKey: "t",
      },
      {
        id: "reopened",
        createdAt: "2026-03-01T09:00:00.000Z",
        unsettledAt: "2026-03-09T12:00:00.000Z",
      },
    ]);
    expect(sorted.map((thread) => thread.id)).toEqual([
      "reopened",
      "new",
      "arranged-first",
      "arranged-last",
    ]);
  });

  it("places an arranged thread between unarranged ones without arranging them", () => {
    const newer = { id: "newer", createdAt: "2026-03-09T12:00:00.000Z" };
    const older = { id: "older", createdAt: "2026-03-09T10:00:00.000Z", unsettledAt: null };
    const arranged = {
      id: "arranged",
      createdAt: "2026-03-01T09:00:00.000Z",
      activeOrderKey: pinOrderKeyBetween(activeThreadSortKey(newer), activeThreadSortKey(older)),
    };
    const brandNew = { id: "brand-new", createdAt: "2026-03-10T09:00:00.000Z" };
    const saved = { id: "saved", createdAt: "2026-03-11T09:00:00.000Z", activeOrderKey: "b" };
    expect(
      sortActiveThreadsByOrderKey([saved, older, arranged, newer, brandNew]).map(
        (thread) => thread.id,
      ),
    ).toEqual(["brand-new", "newer", "arranged", "older", "saved"]);
  });

  it("keeps moves inside a group when the group's first member settles", () => {
    const group = { id: "g", name: "G" };
    const at = (day: number) => `2026-06-0${day}T09:00:00.000Z`;
    const a = { id: "a", createdAt: at(1), group };
    const b = { id: "b", createdAt: at(2), group };
    const c = { id: "c", createdAt: at(3), group };
    const d = { id: "d", createdAt: at(4), group };
    const listed = activeSortKeys([a, b, c, d]);
    const movedB = {
      ...b,
      activeOrderKey: pinOrderKeyBetween(null, listed.get(a)!)!,
      activeOrderAt: at(8),
    };
    const movedD = {
      ...d,
      activeOrderKey: pinOrderKeyBetween(movedB.activeOrderKey, listed.get(a)!)!,
      activeOrderAt: at(8),
    };
    expect(sortActiveThreadsByOrderKey([a, movedB, c, movedD]).map((thread) => thread.id)).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);

    const settledA = { ...a, settledOverride: "settled" as const };
    expect(
      sortActiveThreadsByOrderKey([movedB, c, movedD], undefined, [
        settledA,
        movedB,
        c,
        movedD,
      ]).map((thread) => thread.id),
    ).toEqual(["b", "d", "c"]);
  });
});

describe("sortWaitingOnUserFirst", () => {
  const waitingFirst = <T extends WaitingFirstSortInput>(threads: readonly T[], nowMs: number) =>
    sortWaitingOnUserFirst(threads, nowMs, resolveThreadActivityTimestamp);
  const waitingSinceMs = (thread: WaitingFirstSortInput) =>
    resolveThreadWaitingSinceMs(thread, resolveThreadActivityTimestamp);
  const NOW = "2026-03-09T12:00:00.000Z";
  const NOW_MS = Date.parse(NOW);
  const minutesBefore = (minutes: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(NOW_MS - minutes * 60_000));

  const thread = (input: {
    readonly id: string;
    readonly waiting?: "approval" | "input" | "subagent-approval" | "subagent-input";
    readonly requestAt?: string;
    readonly askedAt?: string;
    readonly activityAt?: string;
    readonly subagentAt?: string;
    readonly requestKind?: "command" | "user_input" | "auth_refresh";
  }): { readonly id: string } & WaitingFirstSortInput => ({
    id: input.id,
    hasPendingApprovals: input.waiting === "approval",
    hasPendingUserInput: input.waiting === "input",
    pendingSubagentRequest:
      input.waiting === "subagent-approval"
        ? "approval"
        : input.waiting === "subagent-input"
          ? "user_input"
          : null,
    pendingUserInputAt: input.askedAt ?? null,
    pendingSubagentRequestAt: input.subagentAt ?? null,
    latestUserMessageAt: input.activityAt ?? null,
    latestRun: null,
    updatedAt: "not a date",
    source: {
      pendingRuntimeRequest:
        input.requestAt === undefined
          ? null
          : {
              id: RuntimeRequestId.make(`request-${input.id}`),
              kind: input.requestKind ?? (input.waiting === "approval" ? "command" : "user_input"),
              createdAt: DateTime.makeUnsafe(input.requestAt),
            },
    },
  });
  const ids = (threads: ReadonlyArray<{ readonly id: string }>) => threads.map(({ id }) => id);

  it("keeps the given order when no thread waits on the user", () => {
    const threads = [
      thread({ id: "c", activityAt: minutesBefore(1) }),
      thread({ id: "a", activityAt: minutesBefore(90) }),
      thread({ id: "b" }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["c", "a", "b"]);
  });

  it("lists waiting threads before the rest, which keep their given order", () => {
    const threads = [
      thread({ id: "idle-1" }),
      thread({ id: "approval", waiting: "approval", requestAt: minutesBefore(5) }),
      thread({ id: "idle-2" }),
      thread({ id: "input", waiting: "input", requestAt: minutesBefore(10) }),
      thread({ id: "idle-3" }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual([
      "input",
      "approval",
      "idle-1",
      "idle-2",
      "idle-3",
    ]);
  });

  it("counts a subagent's pending request as waiting, as the status pill does", () => {
    const threads = [
      thread({ id: "idle" }),
      thread({ id: "child-input", waiting: "subagent-input", activityAt: minutesBefore(3) }),
      thread({ id: "child-approval", waiting: "subagent-approval", activityAt: minutesBefore(4) }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["child-approval", "child-input", "idle"]);
  });

  it("leads with waits under an hour, the one closest to its hour first", () => {
    const threads = [
      thread({ id: "fresh-2m", waiting: "input", requestAt: minutesBefore(2) }),
      thread({ id: "fresh-50m", waiting: "approval", requestAt: minutesBefore(50) }),
      thread({ id: "fresh-20m", waiting: "input", requestAt: minutesBefore(20) }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["fresh-50m", "fresh-20m", "fresh-2m"]);
  });

  it("follows with waits of an hour or more, oldest first", () => {
    const threads = [
      thread({ id: "stale-2h", waiting: "input", requestAt: minutesBefore(120) }),
      thread({ id: "fresh-10m", waiting: "input", requestAt: minutesBefore(10) }),
      thread({ id: "stale-1d", waiting: "approval", requestAt: minutesBefore(24 * 60) }),
      thread({ id: "idle" }),
      thread({ id: "stale-61m", waiting: "input", requestAt: minutesBefore(61) }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual([
      "fresh-10m",
      "stale-1d",
      "stale-2h",
      "stale-61m",
      "idle",
    ]);
  });

  it("moves a wait to the older block at exactly sixty minutes", () => {
    const threads = [
      thread({ id: "at-60m", waiting: "input", requestAt: minutesBefore(60) }),
      thread({ id: "fresh-5m", waiting: "input", requestAt: minutesBefore(5) }),
    ];
    expect(WAITING_FIRST_CACHE_WINDOW_MS).toBe(60 * 60_000);
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["fresh-5m", "at-60m"]);
    expect(ids(waitingFirst(threads, NOW_MS - 1))).toEqual(["at-60m", "fresh-5m"]);
  });

  it("re-sorts as time passes and a wait crosses its hour", () => {
    const threads = [
      thread({ id: "older", waiting: "input", requestAt: minutesBefore(59) }),
      thread({ id: "newer", waiting: "input", requestAt: minutesBefore(30) }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["older", "newer"]);
    const twoMinutesLater = NOW_MS + 2 * 60_000;
    expect(ids(waitingFirst(threads, twoMinutesLater))).toEqual(["newer", "older"]);
  });

  it("keeps the given order for waits that started at the same time", () => {
    const at = minutesBefore(15);
    const threads = [
      thread({ id: "b", waiting: "input", requestAt: at }),
      thread({ id: "a", waiting: "approval", requestAt: at }),
      thread({ id: "c", waiting: "input", requestAt: at }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["b", "a", "c"]);
    expect(ids(waitingFirst([...threads].reverse(), NOW_MS))).toEqual(["c", "a", "b"]);
  });

  it("dates a wait by its request, then the question stamp, then the latest activity", () => {
    expect(
      waitingSinceMs(
        thread({
          id: "request",
          waiting: "input",
          requestAt: minutesBefore(5),
          askedAt: minutesBefore(7),
          activityAt: minutesBefore(9),
        }),
      ),
    ).toBe(NOW_MS - 5 * 60_000);
    expect(
      waitingSinceMs(
        thread({
          id: "asked",
          waiting: "input",
          askedAt: minutesBefore(7),
          activityAt: minutesBefore(9),
        }),
      ),
    ).toBe(NOW_MS - 7 * 60_000);
    expect(
      waitingSinceMs(thread({ id: "activity", waiting: "approval", activityAt: minutesBefore(9) })),
    ).toBe(NOW_MS - 9 * 60_000);
    expect(waitingSinceMs(thread({ id: "unknown", waiting: "approval" }))).toBeNull();
  });

  it("puts waits with no known start after the dated ones", () => {
    const threads = [
      thread({ id: "undated", waiting: "approval" }),
      thread({ id: "stale-3h", waiting: "input", requestAt: minutesBefore(180) }),
      thread({ id: "fresh-1m", waiting: "input", requestAt: minutesBefore(1) }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["fresh-1m", "stale-3h", "undated"]);
  });

  it("dates a subagent's wait by its rolled-up request, not the parent's activity", () => {
    const parent = thread({
      id: "parent",
      waiting: "subagent-approval",
      subagentAt: minutesBefore(2),
      activityAt: minutesBefore(180),
    });
    expect(waitingSinceMs(parent)).toBe(NOW_MS - 2 * 60_000);
    const threads = [
      thread({ id: "stale-own", waiting: "input", requestAt: minutesBefore(120) }),
      parent,
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["parent", "stale-own"]);
    expect(
      waitingSinceMs({
        ...thread({ id: "both", waiting: "input", requestAt: minutesBefore(5) }),
        pendingSubagentRequest: "approval",
        pendingSubagentRequestAt: minutesBefore(8),
      }),
    ).toBe(NOW_MS - 8 * 60_000);
  });

  it("ignores an auth refresh as the start of a wait", () => {
    expect(
      waitingSinceMs(
        thread({
          id: "refresh",
          waiting: "subagent-approval",
          requestAt: minutesBefore(1),
          requestKind: "auth_refresh",
          subagentAt: minutesBefore(30),
        }),
      ),
    ).toBe(NOW_MS - 30 * 60_000);
  });

  it("counts a wait that starts ahead of this clock as a wait of zero", () => {
    const threads = [
      thread({ id: "ahead", waiting: "input", requestAt: minutesBefore(-5) }),
      thread({ id: "fresh-10m", waiting: "input", requestAt: minutesBefore(10) }),
      thread({ id: "now", waiting: "input", requestAt: minutesBefore(0) }),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual(["fresh-10m", "ahead", "now"]);
  });

  it("lifts a finished thread whose reply asked, but not while it runs or after a failure", () => {
    const asked = (
      id: string,
      status: "idle" | "running" | "preparing" | "failed" | null,
      activityAt: string,
    ) => ({
      ...thread({ id, activityAt }),
      latestReplyAsks: true,
      runtime: status === null ? null : ({ status } as never),
    });
    const threads = [
      thread({ id: "plain", activityAt: minutesBefore(5) }),
      asked("running", "running", minutesBefore(5)),
      asked("preparing", "preparing", minutesBefore(5)),
      asked("failed", "failed", minutesBefore(5)),
      asked("idle", "idle", minutesBefore(20)),
      asked("no-runtime", null, minutesBefore(30)),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual([
      "no-runtime",
      "idle",
      "plain",
      "running",
      "preparing",
      "failed",
    ]);
  });

  it("puts waiting work chats ahead of other waiting chats, cache hour first in each", () => {
    const titled = (
      id: string,
      title: string,
      requestAt: string | undefined,
    ): { readonly id: string } & WaitingFirstSortInput => ({
      ...thread(
        requestAt === undefined
          ? { id, activityAt: minutesBefore(1) }
          : { id, waiting: "input", requestAt },
      ),
      title,
    });
    const threads = [
      titled("other-fresh", "docs", minutesBefore(50)),
      titled("work-stale", "123456 fix login", minutesBefore(120)),
      titled("idle-work", "234567 notes", undefined),
      titled("prefixed", "work-notes", minutesBefore(10)),
      titled("seven-digits", "1234567 seven digits", minutesBefore(55)),
      titled("other-stale", "groceries", minutesBefore(90)),
    ];
    expect(ids(waitingFirst(threads, NOW_MS))).toEqual([
      "prefixed",
      "work-stale",
      "seven-digits",
      "other-fresh",
      "other-stale",
      "idle-work",
    ]);
  });
});

describe("isWorkThreadTitle", () => {
  it("reads six digits or a work- prefix at the start as a work chat", () => {
    expect(isWorkThreadTitle("123456 fix login")).toBe(true);
    expect(isWorkThreadTitle("  234567")).toBe(true);
    expect(isWorkThreadTitle("Work-Notes")).toBe(true);
    expect(isWorkThreadTitle("workspace map")).toBe(false);
    expect(isWorkThreadTitle("1234567 deploy")).toBe(false);
    expect(isWorkThreadTitle("item 123456")).toBe(false);
    expect(isWorkThreadTitle(undefined)).toBe(false);
  });
});
