import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList, type PartitionableThread } from "./threadList.ts";
import { sortActiveThreadsByOrderKey, sortPinnedThreadsByOrderKey } from "./threadSort.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

const NOW = "2026-03-09T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const minutesBefore = (minutes: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW_MS - minutes * 60_000));

const row = (input: {
  readonly id: string;
  readonly createdMinutesAgo: number;
  readonly pinned?: boolean;
  readonly waitingMinutes?: number;
}): PartitionableThread =>
  ({
    id: ThreadId.make(input.id),
    environmentId: EnvironmentId.make("environment-1"),
    projectId: ProjectId.make("project-1"),
    lineage: {
      rootThreadId: ThreadId.make(input.id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    handoff: null,
    archivedAt: null,
    createdAt: minutesBefore(input.createdMinutesAgo),
    updatedAt: minutesBefore(input.createdMinutesAgo),
    interactionMode: "default",
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: input.waitingMinutes !== undefined,
    pendingUserInputAt:
      input.waitingMinutes === undefined ? null : minutesBefore(input.waitingMinutes),
    pendingSubagentRequest: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedAt: null,
    snoozedUntil: null,
    pinnedAt: input.pinned === true ? minutesBefore(input.createdMinutesAgo) : null,
    pinOrderKey: null,
    activeOrderKey: null,
  }) as unknown as PartitionableThread;

const threads = [
  row({ id: "pinned-idle", createdMinutesAgo: 1, pinned: true }),
  row({ id: "pinned-waiting", createdMinutesAgo: 300, pinned: true, waitingMinutes: 30 }),
  row({ id: "idle-new", createdMinutesAgo: 2 }),
  row({ id: "waiting-stale", createdMinutesAgo: 400, waitingMinutes: 90 }),
  row({ id: "idle-old", createdMinutesAgo: 500 }),
  row({ id: "waiting-fresh", createdMinutesAgo: 600, waitingMinutes: 10 }),
];
const ids = (list: ReadonlyArray<{ readonly id: string }>) => list.map(({ id }) => id);

describe("partitionThreadList waiting-first order", () => {
  it("keeps the usual Pinned and Active order when the waiting-first order is off", () => {
    const partition = partitionThreadList({ threads, now: NOW });
    const pinned = threads.filter((thread) => thread.pinnedAt != null);
    const active = threads.filter((thread) => thread.pinnedAt == null);
    expect(ids(partition.pinnedThreads)).toEqual(ids(sortPinnedThreadsByOrderKey(pinned)));
    expect(ids(partition.activeThreads)).toEqual(ids(sortActiveThreadsByOrderKey(active)));
    expect(ids(partition.activeThreads)).toEqual([
      "idle-new",
      "waiting-stale",
      "idle-old",
      "waiting-fresh",
    ]);
  });

  it("lists waiting threads first inside Pinned and inside Active when it is on", () => {
    const partition = partitionThreadList({ threads, now: NOW, waitingFirstAtMs: NOW_MS });
    const usual = partitionThreadList({ threads, now: NOW });
    expect(ids(partition.usualPinnedThreads)).toEqual(ids(usual.pinnedThreads));
    expect(ids(partition.usualActiveThreads)).toEqual(ids(usual.activeThreads));
    expect(ids(partition.pinnedThreads)).toEqual(["pinned-waiting", "pinned-idle"]);
    expect(ids(partition.activeThreads)).toEqual([
      "waiting-fresh",
      "waiting-stale",
      "idle-new",
      "idle-old",
    ]);
  });

  it("moves a group as one block to its first waiting member", () => {
    const grouped = (thread: PartitionableThread) => ({
      ...thread,
      group: { id: "group-1", name: "Group" },
    });
    const partition = partitionThreadList({
      threads: [
        row({ id: "idle", createdMinutesAgo: 1 }),
        row({ id: "waiting", createdMinutesAgo: 5, waitingMinutes: 40 }),
        grouped(row({ id: "member-idle", createdMinutesAgo: 20 })),
        grouped(row({ id: "member-waiting", createdMinutesAgo: 10, waitingMinutes: 10 })),
      ],
      now: NOW,
      waitingFirstAtMs: NOW_MS,
    });
    expect(ids(partition.usualActiveThreads).slice(0, 2)).toEqual([
      "member-idle",
      "member-waiting",
    ]);
    expect(ids(partition.activeThreads)).toEqual([
      "waiting",
      "member-waiting",
      "member-idle",
      "idle",
    ]);
  });
});
