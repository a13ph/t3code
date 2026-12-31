import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  claudeTierPlan,
  monthlyPlanPriceUsd,
  readQuotaWeeks,
  recordQuota,
  recordReadings,
} from "./usageQuota.ts";

const reading = (
  usedPercent: number,
  resetsAt: string,
  checkedAt = "2026-08-08T00:00:00.000Z",
  plan = "Claude Max 20x Subscription",
) => ({
  driver: "claudeAgent",
  account: "A@example.com",
  plan,
  usageLimits: {
    checkedAt,
    windows: [
      { id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent, resetsAt },
      {
        id: "scoped",
        kind: "weekly" as const,
        label: "Model",
        usedPercent: 99,
        resetsAt,
        modelIds: ["claude-fable-5"],
      },
    ],
  },
});

describe("subscription meter history", () => {
  it("keeps one highest share per week, whatever order and jitter the reads have", () => {
    const first = recordReadings([], [reading(40, "2026-08-10T15:59:59.600Z")]);
    const lower = recordReadings(first, [reading(12, "2026-08-10T16:00:00.200Z")]);
    expect(lower).toBe(first);

    const half = recordReadings([], [reading(40, "2026-08-10T15:29:59.000Z")]);
    expect(recordReadings(half, [reading(40, "2026-08-10T15:30:01.000Z")])).toBe(half);

    const untouched = recordReadings(lower, [reading(0, "2026-08-17T16:00:00.000Z")]);
    expect(untouched).toBe(first);

    const next = recordReadings(lower, [reading(3, "2026-08-17T16:00:00.000Z")]);
    expect(next.map((week) => [week.resetsAt, week.usedPercent, week.monthlyPriceUsd])).toEqual([
      ["2026-08-10T16:00:00.000Z", 40, 200],
      ["2026-08-17T16:00:00.000Z", 3, 200],
    ]);
  });

  it("notes when an unchanged meter was last read", () => {
    const resetsAt = "2026-08-10T16:00:00.000Z";
    const first = recordReadings([], [reading(40, resetsAt)]);
    const later = recordReadings(first, [reading(40, resetsAt, "2026-08-08T01:00:00.000Z")]);
    expect(later.map((week) => week.observedAt)).toEqual(["2026-08-08T01:00:00.000Z"]);
  });

  it("keeps the newest part of a shared sign-in, and keeps it through a read without one", () => {
    const resetsAt = "2026-08-10T16:00:00.000Z";
    const own = (share: number, checkedAt: string) => {
      const read = reading(40, resetsAt, checkedAt);
      return { ...read, usageLimits: { ...read.usageLimits, ownShare: share } };
    };
    const newest = { share: 0.2, readAt: "2026-08-08T01:00:00.000Z" };
    const first = recordReadings([], [own(0.9, "2026-08-08T00:00:00.000Z")]);
    const later = recordReadings(first, [own(0.2, newest.readAt)]);
    expect(later.map((week) => week.ownShare)).toEqual([newest]);

    const without = recordReadings(later, [reading(41, resetsAt, "2026-08-10T15:29:59.000Z")]);
    expect(without.map((week) => [week.usedPercent, week.ownShare])).toEqual([[41, newest]]);
    // A reading that arrives late is not news.
    expect(recordReadings(without, [own(0.9, "2026-08-08T00:00:00.000Z")])).toBe(without);
    // The same part again is newer, though the meter itself was read only just now.
    const again = recordReadings(without, [own(0.2, "2026-08-10T15:30:01.000Z")]);
    expect(again[0]?.ownShare).toEqual({ share: 0.2, readAt: "2026-08-10T15:30:01.000Z" });
    expect(recordReadings([], [reading(40, resetsAt)])[0]).not.toHaveProperty("ownShare");
  });

  it("starts the week's share again when the plan changes, since the meter is rescaled", () => {
    const resetsAt = "2026-08-10T16:00:00.000Z";
    const small = reading(80, resetsAt, undefined, "Claude Max 5x Subscription");
    const weeks = recordReadings(recordReadings([], [small]), [reading(20, resetsAt)]);
    expect(weeks.map((week) => [week.usedPercent, week.monthlyPriceUsd])).toEqual([[20, 200]]);
  });

  it.effect("moves a record it cannot read aside instead of writing over it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fileSystem.makeTempDirectoryScoped();
      const filePath = path.join(stateDir, "usage-quota-v1.json");
      yield* fileSystem.writeFileString(filePath, '{"weeks":[{"prov');

      yield* recordQuota(stateDir, [reading(40, "2026-08-10T16:00:00.000Z")]);
      const aside = (yield* fileSystem.readDirectory(stateDir)).filter((name) =>
        name.endsWith(".unreadable"),
      );
      expect(aside).toHaveLength(1);
      expect(yield* fileSystem.readFileString(path.join(stateDir, aside[0]!))).toBe(
        '{"weeks":[{"prov',
      );
      expect((yield* readQuotaWeeks(stateDir)).map((week) => week.usedPercent)).toEqual([40]);

      yield* recordQuota(stateDir, [reading(3, "2026-08-17T16:00:00.000Z")]);
      expect((yield* readQuotaWeeks(stateDir)).map((week) => week.usedPercent)).toEqual([40, 3]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("prices only the plans whose tier is named", () => {
    expect(monthlyPlanPriceUsd(claudeTierPlan("default_claude_max_5x")!)).toBe(100);
    expect(monthlyPlanPriceUsd("Claude Ultra Subscription")).toBe(200);
    expect(monthlyPlanPriceUsd("Claude Subscription")).toBeUndefined();
    expect(monthlyPlanPriceUsd("Claude Max Subscription")).toBeUndefined();
    expect(monthlyPlanPriceUsd("ChatGPT Pro 100 Subscription")).toBe(100);
  });
});
