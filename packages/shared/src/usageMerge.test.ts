import {
  USAGE_CONTRACT_VERSION,
  USAGE_MERGE_COMPATIBLE_SINCE,
  type EnvironmentId,
  type UsageBucket,
  type UsageDay,
  type UsageProviderKind,
  type UsageQuotaWeek,
  UsageSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { mergeUsage, type EnvironmentUsage } from "./usageMerge.ts";

const decodeSummary = Schema.decodeUnknownSync(UsageSummary);

function bucket(overrides: Partial<UsageBucket> = {}): UsageBucket {
  return {
    day: "2026-08-07" as UsageDay,
    provider: "claude",
    model: "claude-fable-5",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    costUsd: 10,
    cacheSavingsUsd: 2,
    costSource: "modelPriced",
    records: 5,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

function summary(
  buckets: readonly UsageBucket[],
  sources: readonly {
    provider: UsageProviderKind;
    hostId: string;
    homePath: string;
    volumeId?: string;
    physicalSourceId?: string;
    distinctSessions?: number;
  }[],
  contractVersion: number = USAGE_CONTRACT_VERSION,
): UsageSummary {
  return {
    contractVersion,
    readAt: "2026-08-07T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay: "2026-08-01" as UsageDay,
    untilDay: "2026-08-31" as UsageDay,
    buckets,
    sources: sources.map((source) => ({
      fingerprint: {
        hostId: source.hostId,
        provider: source.provider,
        resolvedHomePath: source.homePath,
        volumeId: source.volumeId ?? `vol-${source.hostId}`,
        ...(source.physicalSourceId === undefined
          ? {}
          : { physicalSourceId: source.physicalSourceId }),
      },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: source.distinctSessions ?? 1,
      message: null,
    })),
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 10 },
    scanDurationMs: 1,
  };
}

function environment(id: string, usageSummary: UsageSummary): EnvironmentUsage {
  return { environmentId: id as EnvironmentId, label: id, summary: usageSummary };
}

describe("mergeUsage", () => {
  it("distinguishes missing rates from zero savings across servers", () => {
    const reported = bucket({ costSource: "providerReported", cacheSavingsUsd: 0 });
    const costs = (...buckets: UsageBucket[]) =>
      mergeUsage(
        buckets.map((b, index) => {
          const hostId = String(index);
          return environment(
            hostId,
            summary([b], [{ provider: "claude", hostId, homePath: "/a" }]),
          );
        }),
        USAGE_CONTRACT_VERSION,
      ).costQuality;

    expect(costs(reported).cacheSavingsStatus).toBe("unavailable");
    expect(costs({ ...reported, pricedCachedInputTokens: 1000 })).toMatchObject({
      cacheSavingsUsd: 0,
      cacheSavingsStatus: "complete",
    });
    expect(costs(bucket(), { ...reported, pricedCachedInputTokens: 0 })).toMatchObject({
      cacheSavingsUsd: 2,
      cacheSavingsStatus: "partial",
    });

    const split = { input: 4, cacheRead: 1, cacheWrite: 1, output: 4 };
    expect(costs(bucket({ categoryCostUsd: split })).cacheSavingsStatus).toBe("complete");
    // An older server's mixed bucket: model-priced records split by category beside an unsplit charge.
    const mixed = bucket({ categoryCostUsd: { ...split, output: 1 } });
    expect(costs(mixed).cacheSavingsStatus).toBe("partial");
  });

  it("counts a shared transcript directory once", () => {
    const shared = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [shared])),
        environment("env-b", summary([bucket()], [shared])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(10);
    expect(merged.records).toBe(5);
    expect(merged.sessions).toBe(1);
    expect(merged.duplicateSources).toHaveLength(1);
    expect(merged.contributingEnvironments).toEqual(["env-a"]);
  });

  it("drops only the duplicated provider, keeping the environment's other one", () => {
    const sharedClaude = {
      provider: "claude" as const,
      hostId: "mac",
      homePath: "/home/theo/.claude",
    };
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [sharedClaude])),
        environment(
          "env-b",
          summary(
            [bucket(), bucket({ provider: "codex", model: "gpt-5.6-sol", costUsd: 4 })],
            [sharedClaude, { provider: "codex", hostId: "mac", homePath: "/home/theo/.codex" }],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(14);
    expect(merged.providers.map((provider) => provider.provider).sort()).toEqual([
      "claude",
      "codex",
    ]);
    expect(merged.sessions).toBe(2);
    expect(
      Object.fromEntries(
        merged.providers.map((provider) => [provider.provider, provider.sessions]),
      ),
    ).toEqual({ claude: 1, codex: 1 });
  });

  it("counts overlapping provider roots once while keeping each environment's unique root", () => {
    const source = (homePath: string) => ({
      provider: "opencode" as const,
      hostId: "host",
      homePath,
    });
    const usage = (sourcePath: string, costUsd: number) =>
      bucket({ provider: "opencode", sourcePath, costUsd });
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary([usage("/shared", 10), usage("/a", 2)], [source("/shared"), source("/a")]),
        ),
        environment(
          "env-b",
          summary([usage("/shared", 10), usage("/b", 3)], [source("/shared"), source("/b")]),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );
    expect(merged.costUsd).toBe(15);
    expect(merged.sessions).toBe(3);
  });

  it("uses the newest scan when environments share the same transcript directory", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const environments = [
      environment("env-a", summary([bucket({ costUsd: 4, records: 2 })], [source])),
      environment("env-b", {
        ...summary([bucket()], [source]),
        readAt: "2026-08-07T01:00:00.000Z",
      }),
    ];

    for (const ordered of [environments, environments.toReversed()]) {
      const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
      expect(merged.costUsd).toBe(10);
      expect(merged.records).toBe(5);
      expect(merged.sessions).toBe(1);
      expect(merged.contributingEnvironments).toEqual(["env-b"]);
      expect(merged.duplicateSources).toEqual(["env-a: /home/theo/.claude"]);
    }
  });

  it("prefers a complete scan over a newer partial scan of the same directory", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const incomplete = summary([bucket({ costUsd: 4, records: 2 })], [source]);
    const partial = environment("new", {
      ...incomplete,
      readAt: "2026-08-07T01:00:00.000Z",
      sources: incomplete.sources.map((entry) => ({ ...entry, status: "partial" as const })),
    });
    const complete = environment("old", summary([bucket()], [source]));

    for (const ordered of [
      [partial, complete],
      [complete, partial],
    ]) {
      const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
      expect(merged.costUsd).toBe(10);
      expect(merged.contributingEnvironments).toEqual(["old"]);
      expect(merged.duplicateSources).toEqual(["new: /home/theo/.claude"]);
    }
    expect(mergeUsage([partial], USAGE_CONTRACT_VERSION).costUsd).toBe(4);
  });

  it("keeps new cells from a later partial scan without recounting older cells", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const complete = environment(
      "old",
      summary([bucket()], [source], USAGE_MERGE_COMPATIBLE_SINCE),
    );
    const partialSummary = summary(
      [
        bucket({ sourcePath: source.homePath, costUsd: 4, records: 2 }),
        bucket({
          day: "2026-08-08" as UsageDay,
          sourcePath: source.homePath,
          costUsd: 3,
          records: 1,
        }),
      ],
      [{ ...source, distinctSessions: 2 }],
    );
    const partial = environment("new", {
      ...partialSummary,
      readAt: "2026-08-08T01:00:00.000Z",
      sources: partialSummary.sources.map((entry) => ({ ...entry, status: "partial" as const })),
    });

    for (const ordered of [
      [complete, partial],
      [partial, complete],
    ]) {
      const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
      expect(merged.costUsd).toBe(13);
      expect(merged.records).toBe(6);
      expect(merged.sessions).toBe(2);
      expect(merged.daily.map(({ day, costUsd }) => [day, costUsd])).toEqual([
        ["2026-08-07", 10],
        ["2026-08-08", 3],
      ]);
      expect(merged.contributingEnvironments).toEqual(
        ordered.map(({ environmentId }) => environmentId),
      );
      expect(merged.duplicateSources).toEqual(["new: /home/theo/.claude"]);
    }

    const filtered = environment("new", {
      ...partial.summary,
      modelFilter: { exclude: [{ model: "claude-fable-5" }] },
    });
    const merged = mergeUsage([complete, filtered], USAGE_CONTRACT_VERSION);
    expect(merged.costUsd).toBe(10);
    expect(merged.sessions).toBe(1);
  });

  it("identifies an environment reporting an older contract version", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary([bucket()], [{ provider: "claude", hostId: "mac", homePath: "/a" }]),
        ),
        environment(
          "env-b",
          summary(
            [bucket()],
            [{ provider: "claude", hostId: "linux", homePath: "/b" }],
            USAGE_MERGE_COMPATIBLE_SINCE - 1,
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(10);
    expect(merged.contractMismatches).toEqual([
      {
        environmentId: "env-b",
        direction: "serverBehind",
        contractVersion: USAGE_MERGE_COMPATIBLE_SINCE - 1,
      },
    ]);
  });

  it("keeps known usage when newer providers and bucket variants cannot be decoded", () => {
    const known = summary([bucket()], [{ provider: "claude", hostId: "mac", homePath: "/a" }]);
    const decoded = decodeSummary({
      ...known,
      buckets: [
        ...known.buckets,
        { ...bucket(), provider: "future-provider", costUsd: 100 },
        { ...bucket(), costSource: "future-pricing", costUsd: 200 },
      ],
      sources: [
        ...known.sources,
        {
          ...known.sources[0],
          fingerprint: {
            ...known.sources[0]?.fingerprint,
            provider: "future-provider",
          },
        },
      ],
    });
    expect(decoded).toEqual(known);
    const merged = mergeUsage([environment("env-a", decoded)], USAGE_CONTRACT_VERSION);
    expect(merged.costUsd).toBe(10);
    expect(merged.totalTokens).toBe(1160);
    expect(merged.contractMismatches).toEqual([]);
  });

  it("keeps two machines apart when hostname and home path collide", () => {
    const shape = { provider: "claude" as const, hostId: "mac", homePath: "/Users/theo/.claude" };
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [{ ...shape, volumeId: "16777220:1234" }])),
        environment("env-b", summary([bucket()], [{ ...shape, volumeId: "16777221:9999" }])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(20);
    expect(merged.duplicateSources).toHaveLength(0);
  });

  describe("one directory seen from both sides of a Windows and WSL boundary", () => {
    // Fingerprints the reporter captured for one NTFS directory, read natively by
    // Windows and through the drvfs mount by WSL. Path and dev:ino both differ.
    const physicalSourceId = "physical-claude-projects";
    const windows = {
      provider: "claude" as const,
      hostId: "MainPC",
      homePath: "C:\\Users\\user\\.claude\\projects",
      volumeId: "1280555009:3659174697951285",
      physicalSourceId,
      distinctSessions: 142,
    };
    const wsl = {
      provider: "claude" as const,
      hostId: "MainPC",
      homePath: "/mnt/c/Users/user/.claude/projects",
      volumeId: "112:3659174697951287",
      physicalSourceId,
      distinctSessions: 142,
    };

    it("counts it once, whichever scan is newer", () => {
      const environments = [
        environment(
          "windows",
          summary([bucket({ sourcePath: windows.homePath, records: 22433 })], [windows]),
        ),
        environment("wsl", {
          ...summary([bucket({ sourcePath: wsl.homePath, records: 22432 })], [wsl]),
          readAt: "2026-08-07T00:05:00.000Z",
        }),
      ];

      for (const ordered of [environments, environments.toReversed()]) {
        const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
        expect(merged.sessions).toBe(142);
        expect(merged.records).toBe(22432);
        expect(merged.costUsd).toBe(10);
        expect(merged.contributingEnvironments).toEqual(["wsl"]);
        expect(merged.duplicateSources).toEqual([`windows: ${windows.homePath}`]);
      }
    });
  });

  describe("plan cost", () => {
    const week: UsageQuotaWeek = {
      provider: "claude",
      accountKey: "a",
      resetsAt: "2026-08-10T00:00:00.000Z",
      monthlyPriceUsd: 200,
      usedPercent: 50,
    };
    // Half of one week of a $200 month.
    const paid = (200 / (365.25 / 12 / 7)) * 0.5;
    const on = (day: string, costUsd = 100) =>
      bucket({ sourcePath: "/a", day: day as UsageDay, costUsd });
    const server = (
      hostId: string,
      buckets: UsageBucket[],
      quotaWeeks?: UsageQuotaWeek[],
      readAt = "2026-08-12T00:00:00.000Z",
    ) =>
      environment(hostId, {
        ...summary(buckets, [{ provider: "claude", hostId, homePath: "/a" }]),
        readAt,
        ...(quotaWeeks === undefined ? {} : { quotaWeeks }),
      });

    it("splits the week the meter saw over every server, read or not", () => {
      const servers = [
        // Two servers round one reset apart, and only the higher reading counts.
        server(
          "one",
          [on("2026-08-07")],
          [{ ...week, usedPercent: 40, resetsAt: "2026-08-10T01:00:00.000Z" }],
        ),
        server("two", [on("2026-08-07")], [week]),
        server("three", [on("2026-09-07", 10)], [week]),
        server("older build", [on("2026-08-07")]),
      ];
      const merged = mergeUsage(servers, USAGE_CONTRACT_VERSION);
      const factor = paid / 300;
      expect(merged.costUsd).toBeCloseTo(paid + 10 * factor);
      expect(merged.planCost?.apiCostUsd).toBe(310);
      expect(merged.planCost?.estimatedUsd).toBeCloseTo(10 * factor);
      expect(merged.planCost?.unconvertedUsd).toBe(0);
    });

    it("charges only this user's part of a sign-in that others use too", () => {
      const observedAt = "2026-08-10T00:00:00.000Z";
      const own = (share: number, readAt: string) => ({ ownShare: { share, readAt } });
      const servers = [
        server("no hub", [], [{ ...week, usedPercent: 49, observedAt }]),
        // Its meter was read last and is the highest, but its hub stopped sending the part early on.
        server(
          "one",
          [on("2026-08-07"), on("2026-09-07", 1)],
          [{ ...week, observedAt, ...own(0.9, "2026-08-05T00:00:00.000Z") }],
        ),
        server(
          "two",
          [],
          [
            {
              ...week,
              usedPercent: 49,
              observedAt: "2026-08-08T00:00:00.000Z",
              ...own(0.1, "2026-08-08T00:00:00.000Z"),
            },
          ],
        ),
      ];
      for (const order of [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
      ]) {
        const merged = mergeUsage(
          order.map((index) => servers[index]!),
          USAGE_CONTRACT_VERSION,
        );
        expect(merged.costUsd).toBeCloseTo(paid * 0.1 * 1.01);
      }

      // A hub that has not counted the week's first calls says 0, which is no price for older days.
      const early = server(
        "one",
        [on("2026-08-07"), on("2026-09-07")],
        [{ ...week, observedAt, ...own(0, observedAt) }],
      );
      expect(mergeUsage([early], USAGE_CONTRACT_VERSION).costUsd).toBeCloseTo(paid * 2);
    });

    it("gives one server or one day its part of the week, not all of it", () => {
      const plan = {
        environments: [
          server("one", [on("2026-08-06"), on("2026-08-07")], [week]),
          server("older build", [on("2026-08-06"), on("2026-08-07")]),
        ],
        incomplete: false,
      };
      const shown = [server("older build", [on("2026-08-07")])];
      const merged = mergeUsage(shown, USAGE_CONTRACT_VERSION, plan);
      expect(merged.costUsd).toBeCloseTo(paid / 4);
      expect(merged.planCost?.estimatedUsd).toBe(0);

      const unsure = mergeUsage(shown, USAGE_CONTRACT_VERSION, { ...plan, incomplete: true });
      expect(unsure.planCost?.estimatedUsd).toBeCloseTo(paid / 4);
    });

    it("marks a week some server has not told all of: still scanning, or off before it ended", () => {
      const estimated = (other: EnvironmentUsage) => {
        const servers = [server("one", [on("2026-08-07")], [week]), other];
        return mergeUsage(servers, USAGE_CONTRACT_VERSION).planCost?.estimatedUsd;
      };
      const other = server("other", [on("2026-08-04")]);
      const [source] = other.summary.sources;
      expect(estimated(other)).toBe(0);
      expect(estimated(server("other", [on("2026-08-04")], [], "2026-08-09T23:30:00.000Z"))).toBe(
        0,
      );
      expect(
        estimated(server("other", [on("2026-08-04")], [], "2026-08-05T00:00:00.000Z")),
      ).toBeCloseTo(paid);
      expect(
        estimated({
          ...other,
          summary: { ...other.summary, sources: [{ ...source!, refreshing: true }] },
        }),
      ).toBeCloseTo(paid);
    });

    it("takes the newest reading when the plan changed within the week", () => {
      const small = {
        ...week,
        monthlyPriceUsd: 100,
        usedPercent: 80,
        observedAt: "2026-08-05T00:00:00.000Z",
      };
      const big = { ...week, usedPercent: 50, observedAt: "2026-08-10T00:00:00.000Z" };
      for (const weeks of [
        [small, big],
        [big, small],
      ]) {
        const merged = mergeUsage(
          [server("one", [on("2026-08-07")], weeks)],
          USAGE_CONTRACT_VERSION,
        );
        expect(merged.costUsd).toBeCloseTo(paid);
      }
    });

    it("carries the rate of a meter last read midweek to the days after, as an estimate", () => {
      const days = [on("2026-08-04"), on("2026-08-07")];
      const read = { ...week, observedAt: "2026-08-04T23:30:00.000Z" };
      const stale = mergeUsage([server("one", days, [read])], USAGE_CONTRACT_VERSION);
      expect(stale.costUsd).toBeCloseTo(2 * paid);
      expect(stale.planCost?.estimatedUsd).toBeCloseTo(2 * paid);

      // The same reading settles the week while it is still the newest thing known.
      const current = mergeUsage(
        [server("one", days.slice(0, 1), [read], "2026-08-04T23:45:00.000Z")],
        USAGE_CONTRACT_VERSION,
      );
      expect(current.costUsd).toBeCloseTo(paid);
      expect(current.planCost?.estimatedUsd).toBe(0);
    });

    it("never charges a guessed week more than the plan costs", () => {
      // Most of the recorded week's use is not in what the servers saw, or all of it.
      const full = 2 * paid;
      const recorded = { ...week, resetsAt: "2026-08-13T00:00:00.000Z" };
      const guessed = [on("2026-08-04", 4000), on("2026-09-06", 1000), on("2026-09-07", 3000)];
      for (const seen of [[on("2026-08-07", 1)], []]) {
        const merged = mergeUsage(
          [server("one", [...guessed, ...seen], [recorded])],
          USAGE_CONTRACT_VERSION,
        );
        expect(merged.daily.map((day) => day.costUsd)).toEqual([
          expect.closeTo(full),
          ...seen.map(() => expect.closeTo(paid)),
          expect.closeTo(full / 4),
          expect.closeTo((full * 3) / 4),
        ]);
        expect(merged.planCost?.estimatedUsd).toBeCloseTo(2 * full);
      }

      const stale = mergeUsage(
        [
          server(
            "one",
            [on("2026-08-04", 1), on("2026-08-07", 999)],
            [{ ...week, observedAt: "2026-08-04T23:30:00.000Z" }],
          ),
        ],
        USAGE_CONTRACT_VERSION,
      );
      expect(stale.costUsd).toBeCloseTo(full);
    });

    it("guesses a week at the price and account of the nearest recorded one", () => {
      const first = { ...week, resetsAt: "2026-08-05T00:00:00.000Z" };
      const second = { ...week, resetsAt: "2026-08-12T00:00:00.000Z" };
      for (const [next, guess] of [
        [{ ...second, monthlyPriceUsd: 100 }, paid],
        [{ ...second, accountKey: "b" }, 2 * paid],
      ] as const) {
        const merged = mergeUsage(
          [server("one", [on("2026-08-04", 1), on("2026-09-07", 1000)], [first, next])],
          USAGE_CONTRACT_VERSION,
        );
        expect(merged.daily.at(-1)?.costUsd).toBeCloseTo(guess);
      }
    });

    it("counts shown use that the plan's answer does not have", () => {
      const plan = { environments: [server("one", [on("2026-08-07", 1)], [week])] };
      const newer = server("one", [on("2026-08-07", 1000)]);
      const unanswered = server("two", [on("2026-08-06", 1000), on("2026-08-07", 1000)]);
      for (const [shown, incomplete] of [
        [[newer], false],
        [[newer, unanswered], true],
        [[unanswered], true],
      ] as const) {
        const merged = mergeUsage(shown, USAGE_CONTRACT_VERSION, { ...plan, incomplete });
        expect(merged.costUsd).toBeCloseTo(paid);
        expect(merged.planCost?.estimatedUsd).toBeCloseTo(incomplete ? paid : 0);
      }
    });

    it("charges a week that a reset ahead of time cut short only for the days it ran", () => {
      const merged = mergeUsage(
        [
          server(
            "one",
            [on("2026-08-04"), on("2026-08-08")],
            [week, { ...week, resetsAt: "2026-08-13T00:00:00.000Z" }],
          ),
        ],
        USAGE_CONTRACT_VERSION,
      );
      expect(merged.daily.map((day) => day.costUsd)).toEqual([
        expect.closeTo((paid * 3) / 7),
        expect.closeTo(paid),
      ]);
    });
  });
});
