// oxlint-disable effecttsgo/global-date -- local calendar times for cron.
import { describe, expect, it } from "@effect/vitest";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterWakeThread } from "@t3tools/provider-core/server/ProviderAdapter";

import {
  type ParkedWake,
  RECURRING_JOB_MAX_AGE_MS,
  adoptedWake,
  deliveryText,
  makeClaudeWakeTracker,
  nextCronMatch,
  nextDueAfterDelivery,
  parseCronCreateJobId,
  parseCronDeleteJobId,
  parseScheduleWakeupDelaySeconds,
  parkedWakeFromRow,
  planPark,
  supersededWakeups,
} from "./ClaudeWakeParking.ts";

const MINUTE = 60_000;
const local = (year: number, month: number, day: number, hour: number, minute: number) =>
  new Date(year, month - 1, day, hour, minute).getTime();
const NOW = local(2026, 6, 15, 10, 0);

const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const toolResult = (id: string, content: unknown, isError = false) => ({
  type: "user",
  parent_tool_use_id: null,
  message: {
    content: [
      { type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) },
    ],
  },
});
const lifecycle = (state: string, extra: Record<string, unknown> = {}) => ({
  type: "command_lifecycle",
  state,
  ...extra,
});

const scheduleWakeup = (
  tracker: ReturnType<typeof makeClaudeWakeTracker>,
  id: string,
  delaySeconds: number,
  at: number,
  prompt = "<<autonomous-loop-dynamic>>",
) => {
  tracker.observe(toolUse(id, "ScheduleWakeup", { delaySeconds, prompt, reason: "poll" }), at);
  tracker.observe(toolResult(id, `Next wakeup scheduled for 10:10:00 (in ${delaySeconds}s).`), at);
};

const thread = (
  wakes: ProviderAdapterWakeThread["wakes"],
  lastWakeupCallAtMs: number | null = null,
): ProviderAdapterWakeThread => ({
  threadId: ThreadId.make("thread-a"),
  providerThreadId: ProviderThreadId.make("provider-thread-a"),
  nativeSessionId: "session-a",
  wakes,
  lastWakeupCallAtMs,
});

const parked = (overrides: Partial<ParkedWake>): ParkedWake => ({
  wakeId: "session-a:wakeup:toolu_1",
  threadId: "thread-a",
  providerThreadId: "provider-thread-a",
  nativeSessionId: "session-a",
  kind: "wakeup",
  jobId: null,
  cron: null,
  prompt: "<<autonomous-loop-dynamic>>",
  recurring: false,
  createdAtMs: NOW,
  dueAtMs: NOW + 30 * MINUTE,
  parkedAtMs: NOW,
  ...overrides,
});

describe("tool result parsing", () => {
  it("reads the delay of a ScheduleWakeup result", () => {
    expect(
      parseScheduleWakeupDelaySeconds(
        "Next wakeup scheduled for 10:10:00 (in 602s). Give the user a status update.",
      ),
    ).toBe(602);
    expect(parseScheduleWakeupDelaySeconds("Loop stopped.")).toBeNull();
  });

  it("reads the job id of one-shot and recurring CronCreate results", () => {
    expect(
      parseCronCreateJobId(
        "Scheduled one-shot task 1a2b3c4d (at 23:59 on 31 Dec). Next run: soon.",
      ),
    ).toBe("1a2b3c4d");
    expect(
      parseCronCreateJobId(
        "Scheduled recurring job 0a1b2c3d (every 5 minutes). Auto-expires after 7 days.",
      ),
    ).toBe("0a1b2c3d");
    expect(parseCronCreateJobId("Something else")).toBeNull();
  });

  it("reads the job id of a CronDelete result", () => {
    expect(parseCronDeleteJobId("Cancelled job 1a2b3c4d.")).toBe("1a2b3c4d");
  });
});

describe("wake tracker", () => {
  it("records a ScheduleWakeup due relative to the result's arrival, once", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(
      toolUse("toolu_1", "ScheduleWakeup", {
        delaySeconds: 600,
        prompt: "<<autonomous-loop-dynamic>>",
      }),
      NOW - 5_000,
    );
    const result = toolResult("toolu_1", "Next wakeup scheduled for 10:10:00 (in 600s).");
    tracker.observe(result, NOW);
    // A wake-buffer replay of the same frames must not add it again.
    tracker.observe(result, NOW + 30_000);
    expect(tracker.wakes()).toEqual([
      {
        kind: "wakeup",
        toolUseId: "toolu_1",
        dueAtMs: NOW + 10 * MINUTE,
        prompt: "<<autonomous-loop-dynamic>>",
      },
    ]);
    expect(tracker.lastWakeupCallAtMs()).toBe(NOW);
  });

  it("hands over a kept wakeup after reattachment without replay postponing it", () => {
    const before = makeClaudeWakeTracker();
    scheduleWakeup(before, "wake", 600, NOW, "Resume review");
    const wake = before.wakes().find((entry) => entry.kind === "wakeup")!;
    const after = makeClaudeWakeTracker();
    after.restoreWakeup(wake, before.lastWakeupCallAtMs());
    expect(after.wakes()).toEqual([wake]);
    scheduleWakeup(after, "wake", 600, NOW + MINUTE, "Resume review");
    expect(after.takeWakeups()).toEqual([wake]);
    expect(after.lastWakeupCallAtMs()).toBe(NOW);

    const earlier = makeClaudeWakeTracker();
    scheduleWakeup(earlier, "old", 30, NOW);
    scheduleWakeup(earlier, "wake", 600, NOW, "Resume review");
    const restored = makeClaudeWakeTracker();
    restored.restoreReplay(earlier.replayState());
    restored.restoreWakeup(wake, NOW);
    scheduleWakeup(restored, "old", 30, NOW + MINUTE);
    scheduleWakeup(restored, "wake", 600, NOW + MINUTE);
    expect(restored.wakes()).toEqual([wake]);
    const start = lifecycle("started", { command_uuid: "id", wakeup_source: "timer" });
    earlier.observe(start, NOW + 10 * MINUTE);
    const firing = earlier.wakes().find((entry) => entry.kind === "wakeup")!;
    const finishing = makeClaudeWakeTracker();
    finishing.restoreReplay(earlier.replayState());
    finishing.restoreWakeup(firing, NOW);
    finishing.observe(lifecycle("completed", { command_uuid: "id" }), NOW + 11 * MINUTE);
    expect(finishing.takeWakeups({ includeFiring: true })).toEqual([]);

    earlier.observe(toolUse("next", "ScheduleWakeup", { prompt: "Next" }), NOW);
    const split = makeClaudeWakeTracker();
    split.restoreReplay(earlier.replayState());
    split.observe(toolResult("next", "Next wakeup scheduled for 10:10:00 (in 60s)."), NOW);
    expect(split.wakes()).toMatchObject([{ toolUseId: "next", prompt: "Next" }]);
  });

  it("keeps session jobs and unfinished scheduling calls across keeper replay", () => {
    const before = makeClaudeWakeTracker();
    const create = toolUse("create", "CronCreate", {
      cron: "*/15 * * * *",
      prompt: "Check progress",
    });
    const result = toolResult("create", "Scheduled recurring job 12ab (every 15 minutes).");
    before.observe(create, NOW);
    before.observe(result, NOW);
    before.observe(toolUse("remove", "CronDelete", { id: "12ab" }), NOW);
    before.observe(
      toolUse("next", "CronCreate", { cron: "15 10 * * *", prompt: "Next", recurring: false }),
      NOW,
    );
    const after = makeClaudeWakeTracker();
    after.restoreReplay(before.replayState());
    expect(after.wakes()).toEqual(before.wakes());
    after.observe(create, NOW + MINUTE);
    after.observe(result, NOW + MINUTE);
    expect(after.wakes()).toEqual(before.wakes());
    after.observe(toolResult("remove", "Cancelled."), NOW + MINUTE);
    after.observe(toolResult("next", "Scheduled one-shot task 34cd (later)."), NOW + MINUTE);
    expect(after.wakes()).toMatchObject([{ jobId: "34cd", prompt: "Next", recurring: false }]);
    expect(planPark({ threads: [thread(after.wakes())], nowMs: NOW + MINUTE }).rows).toMatchObject([
      { jobId: "34cd", dueAtMs: NOW + 15 * MINUTE },
    ]);
  });

  it("keeps one pending wakeup: a new ScheduleWakeup replaces the earlier one", () => {
    const tracker = makeClaudeWakeTracker();
    scheduleWakeup(tracker, "toolu_1", 600, NOW);
    scheduleWakeup(tracker, "toolu_2", 1200, NOW + MINUTE);
    expect(tracker.wakes()).toEqual([
      {
        kind: "wakeup",
        toolUseId: "toolu_2",
        dueAtMs: NOW + MINUTE + 20 * MINUTE,
        prompt: "<<autonomous-loop-dynamic>>",
      },
    ]);
    expect(tracker.lastWakeupCallAtMs()).toBe(NOW + MINUTE);
  });

  it("ignores a failed call, and stop:true clears every wakeup but no job", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(toolUse("toolu_e", "ScheduleWakeup", { prompt: "p", delaySeconds: 60 }), NOW);
    tracker.observe(
      toolResult("toolu_e", "Next wakeup scheduled for 10:01:00 (in 60s).", true),
      NOW,
    );
    expect(tracker.wakes()).toEqual([]);
    expect(tracker.lastWakeupCallAtMs()).toBeNull();
    scheduleWakeup(tracker, "toolu_1", 60, NOW);
    tracker.observe(toolUse("toolu_c", "CronCreate", { cron: "*/5 * * * *", prompt: "poll" }), NOW);
    tracker.observe(
      toolResult("toolu_c", "Scheduled recurring job 0a1b2c3d (every 5 minutes)."),
      NOW,
    );
    tracker.observe(toolUse("toolu_2", "ScheduleWakeup", { stop: true }), NOW + MINUTE);
    tracker.observe(toolResult("toolu_2", [{ type: "text", text: "Loop stopped." }]), NOW + MINUTE);
    expect(tracker.wakes().map((wake) => wake.kind)).toEqual(["cron"]);
    expect(tracker.lastWakeupCallAtMs()).toBe(NOW + MINUTE);
  });

  it("reads the due time from the structured result when the text has none", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(toolUse("toolu_1", "ScheduleWakeup", { delaySeconds: 60, prompt: "p" }), NOW);
    tracker.observe(
      {
        ...toolResult("toolu_1", "Scheduled."),
        tool_use_result: { scheduledFor: NOW + 2 * MINUTE },
      },
      NOW,
    );
    expect(tracker.wakes()).toEqual([
      { kind: "wakeup", toolUseId: "toolu_1", dueAtMs: NOW + 2 * MINUTE, prompt: "p" },
    ]);
  });

  it("forgets everything once the user stops it, a wakeup parked before included", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(toolUse("toolu_c", "CronCreate", { cron: "0 3 * * *", prompt: "poll" }), NOW);
    tracker.observe(toolResult("toolu_c", "Scheduled recurring job 0a1b2c3d (daily)."), NOW);
    scheduleWakeup(tracker, "toolu_1", 600, NOW);
    tracker.stopped(NOW + MINUTE);
    expect(tracker.wakes()).toEqual([]);
    expect(supersededWakeups([parked({})], tracker.lastWakeupCallAtMs())).toHaveLength(1);
  });

  it("drops the replaced wakeup when a new ScheduleWakeup result cannot be read", () => {
    const tracker = makeClaudeWakeTracker();
    scheduleWakeup(tracker, "toolu_1", 600, NOW);
    tracker.observe(toolUse("toolu_2", "ScheduleWakeup", { delaySeconds: 60, prompt: "p" }), NOW);
    tracker.observe(toolResult("toolu_2", "Wakeup set."), NOW + MINUTE);
    expect(tracker.wakes()).toEqual([]);
    expect(tracker.lastWakeupCallAtMs()).toBe(NOW + MINUTE);
  });

  it("counts a stop that comes back as an error, so a parked loop is not sent", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(toolUse("toolu_s", "ScheduleWakeup", { stop: true }), NOW);
    tracker.observe(toolResult("toolu_s", "No wakeup is scheduled.", true), NOW);
    expect(tracker.lastWakeupCallAtMs()).toBe(NOW);
  });

  it("records session CronCreate jobs, drops them on CronDelete, and leaves durable jobs alone", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(
      toolUse("toolu_c1", "CronCreate", {
        cron: "59 23 31 12 *",
        prompt: "say PING",
        recurring: false,
      }),
      NOW,
    );
    tracker.observe(
      toolResult("toolu_c1", [
        { type: "text", text: "Scheduled one-shot task 1a2b3c4d (at 23:59 on 31 Dec)." },
      ]),
      NOW,
    );
    tracker.observe(
      toolUse("toolu_c2", "CronCreate", { cron: "*/5 * * * *", prompt: "poll", durable: true }),
      NOW,
    );
    tracker.observe(
      toolResult("toolu_c2", "Scheduled recurring job 0a1b2c3d (every 5 minutes)."),
      NOW,
    );
    expect(tracker.wakes()).toEqual([
      {
        kind: "cron",
        jobId: "1a2b3c4d",
        cron: "59 23 31 12 *",
        prompt: "say PING",
        recurring: false,
        createdAtMs: NOW,
        dueAtMs: local(2026, 12, 31, 23, 59),
      },
    ]);
    tracker.observe(toolUse("toolu_d", "CronDelete", { id: "1a2b3c4d" }), NOW);
    tracker.observe(toolResult("toolu_d", "Cancelled job 1a2b3c4d."), NOW);
    expect(tracker.wakes()).toEqual([]);
  });

  it("marks the one-shot a wake turn fired until that turn completes, then drops it", () => {
    const tracker = makeClaudeWakeTracker();
    scheduleWakeup(tracker, "toolu_1", 600, NOW);
    tracker.observe(
      lifecycle("started", { command_uuid: "c1", wakeup_source: "schedule_wakeup" }),
      NOW + 10 * MINUTE,
    );
    expect(tracker.wakes()).toEqual([
      {
        kind: "wakeup",
        toolUseId: "toolu_1",
        dueAtMs: NOW + 10 * MINUTE,
        prompt: "<<autonomous-loop-dynamic>>",
        firing: true,
      },
    ]);
    tracker.observe(lifecycle("completed", { command_uuid: "c1" }), NOW + 11 * MINUTE);
    expect(tracker.wakes()).toEqual([]);
  });

  it("drops the fired one-shot when its turn ends on a result frame or with the process", () => {
    const byResult = makeClaudeWakeTracker();
    scheduleWakeup(byResult, "toolu_1", 600, NOW);
    byResult.observe(lifecycle("started", { wakeup_source: "schedule_wakeup" }), NOW + 10 * MINUTE);
    byResult.observe({ type: "result", subtype: "success" }, NOW + 11 * MINUTE);
    expect(byResult.wakes()).toEqual([]);
    const byExit = makeClaudeWakeTracker();
    scheduleWakeup(byExit, "toolu_1", 600, NOW);
    byExit.observe(lifecycle("started", { wakeup_source: "schedule_wakeup" }), NOW + 10 * MINUTE);
    byExit.processEnded();
    expect(byExit.wakes()).toEqual([]);
  });

  it("keeps the wakeup a firing turn schedules, so its loop goes on", () => {
    const tracker = makeClaudeWakeTracker();
    scheduleWakeup(tracker, "toolu_1", 600, NOW);
    tracker.observe(
      lifecycle("started", { command_uuid: "c1", wakeup_source: "schedule_wakeup" }),
      NOW + 10 * MINUTE,
    );
    scheduleWakeup(tracker, "toolu_2", 600, NOW + 11 * MINUTE);
    tracker.observe(lifecycle("completed", { command_uuid: "c1" }), NOW + 12 * MINUTE);
    expect(tracker.wakes()).toEqual([
      {
        kind: "wakeup",
        toolUseId: "toolu_2",
        dueAtMs: NOW + 21 * MINUTE,
        prompt: "<<autonomous-loop-dynamic>>",
      },
    ]);
  });

  it("hands over its ScheduleWakeup calls but neither a firing one nor a job", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(toolUse("toolu_c", "CronCreate", { cron: "0 3 * * *", prompt: "poll" }), NOW);
    tracker.observe(toolResult("toolu_c", "Scheduled recurring job 0a1b2c3d (daily)."), NOW);
    scheduleWakeup(tracker, "toolu_1", 600, NOW);
    expect(tracker.takeWakeups()).toEqual([
      {
        kind: "wakeup",
        toolUseId: "toolu_1",
        dueAtMs: NOW + 10 * MINUTE,
        prompt: "<<autonomous-loop-dynamic>>",
      },
    ]);
    expect(tracker.wakes().map((wake) => wake.kind)).toEqual(["cron"]);
    scheduleWakeup(tracker, "toolu_2", 60, NOW);
    tracker.observe(lifecycle("started", { wakeup_source: "schedule_wakeup" }), NOW + MINUTE);
    expect(tracker.takeWakeups()).toEqual([]);
    expect(tracker.wakes().map((wake) => wake.kind)).toEqual(["cron", "wakeup"]);
    // A crash cut the turn short: its wakeup is handed over too, to be sent again.
    expect(tracker.takeWakeups({ includeFiring: true })).toEqual([
      {
        kind: "wakeup",
        toolUseId: "toolu_2",
        dueAtMs: NOW + MINUTE,
        prompt: "<<autonomous-loop-dynamic>>",
        firing: true,
      },
    ]);
    expect(tracker.wakes().map((wake) => wake.kind)).toEqual(["cron"]);
  });

  it("keeps a wakeup not yet due when a wake turn starts, and ends the turn with the process", () => {
    const tracker = makeClaudeWakeTracker();
    scheduleWakeup(tracker, "toolu_1", 3600, NOW);
    tracker.observe(lifecycle("started", { wakeup_source: "schedule_wakeup" }), NOW + MINUTE);
    expect(tracker.wakes()).toHaveLength(1);
    tracker.processEnded();
    expect(tracker.wakes()).toHaveLength(1);
  });

  it("drops no wakeup when a wake turn starts while a recurring job is due", () => {
    const tracker = makeClaudeWakeTracker();
    tracker.observe(
      toolUse("toolu_c", "CronCreate", { cron: "*/15 * * * *", prompt: "poll" }),
      NOW,
    );
    tracker.observe(
      toolResult("toolu_c", "Scheduled recurring job 0a1b2c3d (every 15 minutes)."),
      NOW,
    );
    scheduleWakeup(tracker, "toolu_1", 15 * 60 + 60, NOW);
    tracker.observe(
      lifecycle("started", { command_uuid: "c1", wakeup_source: "schedule_wakeup" }),
      NOW + 15 * MINUTE,
    );
    expect(tracker.wakes().map((wake) => wake.kind)).toEqual(["cron", "wakeup"]);
  });

  it("adopts restored jobs once, and never a ScheduleWakeup", () => {
    const tracker = makeClaudeWakeTracker();
    const job = {
      kind: "cron" as const,
      jobId: "0a1b2c3d",
      cron: "*/5 * * * *",
      prompt: "poll",
      recurring: true,
      createdAtMs: NOW - MINUTE,
      dueAtMs: null,
    };
    tracker.adopt([
      job,
      { kind: "wakeup", toolUseId: "toolu_old", dueAtMs: NOW + MINUTE, prompt: "p" },
    ]);
    tracker.adopt([job]);
    expect(tracker.wakes()).toEqual([job]);
  });
});

describe("cron matching", () => {
  it("applies a step even when both day fields start with a wildcard", () => {
    const after = local(2027, 1, 1, 10, 0);
    expect(nextCronMatch("0 9 */2 * *", after)).toBe(local(2027, 1, 3, 9, 0));
    expect(nextCronMatch("0 9 * * */2", after)).toBe(local(2027, 1, 2, 9, 0));
  });
  it("finds the next local minute matching each field", () => {
    expect(nextCronMatch("59 23 31 12 *", local(2026, 6, 15, 10, 7))).toBe(
      local(2026, 12, 31, 23, 59),
    );
    expect(nextCronMatch("*/15 * * * *", local(2026, 6, 15, 10, 7))).toBe(
      local(2026, 6, 15, 10, 15),
    );
    expect(nextCronMatch("0 9-17/4 * * *", local(2026, 6, 15, 10, 7))).toBe(
      local(2026, 6, 15, 13, 0),
    );
    expect(nextCronMatch("30 8 * 1,7 *", local(2026, 6, 15, 10, 7))).toBe(local(2026, 7, 1, 8, 30));
  });

  it("is strictly after the given time", () => {
    const at = local(2026, 6, 15, 10, 15);
    expect(nextCronMatch("15 10 * * *", at)).toBe(local(2026, 6, 16, 10, 15));
    expect(nextCronMatch("15 10 * * *", at - 30_000)).toBe(at);
  });

  it("fires on either day field when both are restricted, and reads 7 as Sunday", () => {
    // 2026-06-15 is a Monday.
    expect(nextCronMatch("0 9 20 * 3", local(2026, 6, 15, 10, 0))).toBe(local(2026, 6, 17, 9, 0));
    expect(nextCronMatch("0 9 * * 7", local(2026, 6, 15, 10, 0))).toBe(local(2026, 6, 21, 9, 0));
  });

  it("returns null for expressions it cannot read or that never match", () => {
    expect(nextCronMatch("61 * * * *", 0)).toBeNull();
    expect(nextCronMatch("0-61 * * * *", 0)).toBeNull();
    expect(nextCronMatch("* * * *", 0)).toBeNull();
    expect(nextCronMatch("@hourly", 0)).toBeNull();
    expect(nextCronMatch("0 0 30 2 *", local(2026, 1, 1, 0, 0))).toBeNull();
  });
});

describe("parking", () => {
  it("parks wakeups and session jobs, leaving behind one-shots already due", () => {
    const plan = planPark({
      nowMs: NOW,
      threads: [
        thread([
          { kind: "wakeup", toolUseId: "toolu_1", dueAtMs: NOW + 30 * MINUTE, prompt: "loop" },
          {
            kind: "cron",
            jobId: "a1",
            cron: "*/15 * * * *",
            prompt: "poll",
            recurring: true,
            createdAtMs: NOW - MINUTE,
            dueAtMs: null,
          },
          {
            kind: "cron",
            jobId: "b2",
            cron: "59 9 15 6 *",
            prompt: "late",
            recurring: false,
            createdAtMs: NOW - 10 * MINUTE,
            dueAtMs: NOW - MINUTE,
          },
        ]),
      ],
    });
    const { rows } = plan;
    expect(rows.map((row) => [row.wakeId, row.dueAtMs])).toEqual([
      ["session-a:wakeup:toolu_1", NOW + 30 * MINUTE],
      ["session-a:cron:a1", local(2026, 6, 15, 10, 15)],
    ]);
    expect(rows.every((row) => row.parkedAtMs === NOW)).toBe(true);
    const due = planPark({
      nowMs: NOW,
      threads: [thread([{ kind: "wakeup", toolUseId: "toolu_2", dueAtMs: NOW, prompt: "p" }])],
    });
    expect(due.rows).toEqual([]);
  });

  it("parks a one-shot whose turn runs now as due now, and an overdue one when no process held it", () => {
    const overdueJob = {
      kind: "cron" as const,
      jobId: "b2",
      cron: "59 9 15 6 *",
      prompt: "late",
      recurring: false,
      createdAtMs: NOW - 10 * MINUTE,
      dueAtMs: NOW - MINUTE,
    };
    const firing = planPark({
      nowMs: NOW,
      threads: [
        thread([
          {
            kind: "wakeup",
            toolUseId: "toolu_1",
            dueAtMs: NOW - MINUTE,
            prompt: "p",
            firing: true,
          },
          overdueJob,
        ]),
      ],
    });
    expect(firing.rows.map((row) => [row.wakeId, row.dueAtMs])).toEqual([
      ["session-a:wakeup:toolu_1", NOW],
    ]);
    const firingJob = planPark({
      nowMs: NOW,
      threads: [thread([{ ...overdueJob, firing: true }])],
    });
    expect(firingJob.rows.map((row) => [row.wakeId, row.dueAtMs])).toEqual([
      ["session-a:cron:b2", NOW],
    ]);
    const orphaned = planPark({
      nowMs: NOW,
      sendOverdue: true,
      threads: [
        thread([
          { kind: "wakeup", toolUseId: "toolu_2", dueAtMs: NOW - MINUTE, prompt: "p" },
          overdueJob,
        ]),
      ],
    });
    expect(orphaned.rows.map((row) => [row.wakeId, row.dueAtMs])).toEqual([
      ["session-a:wakeup:toolu_2", NOW],
      ["session-a:cron:b2", NOW],
    ]);
  });

  it("refuses a schedule it cannot read but keeps the rest, and skips an expired recurring job", () => {
    const unreadable = planPark({
      nowMs: NOW,
      threads: [
        thread([
          {
            kind: "cron",
            jobId: "x",
            cron: "@hourly",
            prompt: "p",
            recurring: true,
            createdAtMs: NOW,
            dueAtMs: null,
          },
          { kind: "wakeup", toolUseId: "toolu_1", dueAtMs: NOW + 30 * MINUTE, prompt: "loop" },
        ]),
      ],
    });
    expect(unreadable.unreadableJobIds).toEqual(["x"]);
    expect(unreadable.rows.map((row) => row.wakeId)).toEqual(["session-a:wakeup:toolu_1"]);
    const expired = planPark({
      nowMs: NOW,
      threads: [
        thread([
          {
            kind: "cron",
            jobId: "y",
            cron: "*/5 * * * *",
            prompt: "p",
            recurring: true,
            createdAtMs: NOW - RECURRING_JOB_MAX_AGE_MS,
            dueAtMs: null,
          },
        ]),
      ],
    });
    expect(expired.rows).toEqual([]);
  });

  it("finds a parked wakeup that a later process replaced or stopped", () => {
    const row = parked({ parkedAtMs: NOW });
    const job = parked({
      wakeId: "session-a:cron:a1",
      kind: "cron",
      jobId: "a1",
      cron: "*/5 * * * *",
    });
    expect(supersededWakeups([row, job], null)).toEqual([]);
    expect(supersededWakeups([row, job], NOW - 1)).toEqual([]);
    expect(supersededWakeups([row, job], NOW + MINUTE)).toEqual([row]);
  });
});

describe("delivery", () => {
  it("sends /loop for the placeholder and any other prompt as it is", () => {
    expect(deliveryText("<<autonomous-loop-dynamic>>")).toBe("/loop");
    expect(deliveryText("/loop check the deploy")).toBe("/loop check the deploy");
    expect(deliveryText("say PING")).toBe("say PING");
  });

  it("removes a one-shot and moves a recurring job on to its next match", () => {
    expect(nextDueAfterDelivery(parked({}), NOW + 30 * MINUTE)).toBeNull();
    const oneShotJob = parked({
      wakeId: "session-a:cron:b2",
      kind: "cron",
      jobId: "b2",
      cron: "*/15 * * * *",
      recurring: false,
      dueAtMs: local(2026, 6, 15, 10, 15),
    });
    expect(nextDueAfterDelivery(oneShotJob, local(2026, 6, 15, 10, 15))).toBeNull();
    const job = parked({
      kind: "cron",
      jobId: "a1",
      cron: "*/15 * * * *",
      recurring: true,
      dueAtMs: local(2026, 6, 15, 10, 15),
    });
    expect(nextDueAfterDelivery(job, local(2026, 6, 15, 10, 15))).toBe(local(2026, 6, 15, 10, 30));
    expect(
      nextDueAfterDelivery({ ...job, createdAtMs: NOW - RECURRING_JOB_MAX_AGE_MS }, NOW),
    ).toBeNull();
  });

  it("moves a recurring job that missed several matches past the delivery time", () => {
    const job = parked({
      kind: "cron",
      jobId: "a1",
      cron: "*/15 * * * *",
      recurring: true,
      dueAtMs: local(2026, 6, 15, 10, 15),
    });
    expect(nextDueAfterDelivery(job, local(2026, 6, 15, 12, 7))).toBe(local(2026, 6, 15, 12, 15));
  });

  it("hands back parked jobs as wakeups a resumed process holds, never a ScheduleWakeup", () => {
    expect(adoptedWake(parked({}))).toBeNull();
    expect(
      adoptedWake(
        parked({
          kind: "cron",
          jobId: "b2",
          cron: "59 23 31 12 *",
          dueAtMs: local(2026, 12, 31, 23, 59),
        }),
      ),
    ).toEqual({
      kind: "cron",
      jobId: "b2",
      cron: "59 23 31 12 *",
      prompt: "<<autonomous-loop-dynamic>>",
      recurring: false,
      createdAtMs: NOW,
      dueAtMs: local(2026, 12, 31, 23, 59),
    });
  });
});

describe("table rows", () => {
  it("reads rows back, and refuses rows it does not know", () => {
    const row = {
      wake_id: "session-a:cron:a1",
      thread_id: "thread-a",
      provider_thread_id: "provider-thread-a",
      native_session_id: "session-a",
      kind: "cron",
      job_id: "a1",
      cron: "*/5 * * * *",
      prompt: "poll",
      recurring: 1,
      created_at_ms: NOW,
      due_at_ms: NOW + 5 * MINUTE,
      parked_at_ms: NOW,
    };
    expect(parkedWakeFromRow(row)).toEqual(
      parked({
        wakeId: "session-a:cron:a1",
        kind: "cron",
        jobId: "a1",
        cron: "*/5 * * * *",
        prompt: "poll",
        recurring: true,
        dueAtMs: NOW + 5 * MINUTE,
      }),
    );
    expect(parkedWakeFromRow({ ...row, kind: "future" })).toBeNull();
  });
});
