// Records what each subscription's weekly meter showed, since no provider reports past weeks.
import {
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  type UsageProviderKind,
  UsageQuotaWeek,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameQuotaWeek, newestOwnShare } from "@t3tools/shared/usageQuota";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure reading fold.
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const QUOTA_FILE = "usage-quota-v1.json";

/** An unchanged meter is written again this often, to tell a fresh reading from an old one. */
const OBSERVED_STEP_MS = 10 * 60_000;

const QuotaFile = Schema.fromJsonString(Schema.Struct({ weeks: Schema.Array(UsageQuotaWeek) }));
const decodeQuotaFile = Schema.decodeUnknownEffect(QuotaFile);
const encodeQuotaFile = Schema.encodeEffect(QuotaFile);

const ClaudeAccountFile = Schema.fromJsonString(
  Schema.Struct({
    oauthAccount: Schema.optional(
      Schema.Struct({
        emailAddress: Schema.optional(Schema.NullOr(Schema.String)),
        organizationRateLimitTier: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
);
const decodeClaudeAccountFile = Schema.decodeUnknownEffect(ClaudeAccountFile);

const PROVIDER_OF_DRIVER: Readonly<Record<string, UsageProviderKind>> = {
  claudeAgent: "claude",
  codex: "codex",
};

/** List price per month, from the plan names the providers report. Unknown plans stay unpriced. */
export function monthlyPlanPriceUsd(plan: string): number | undefined {
  const name = plan.toLowerCase();
  if (name.startsWith("claude")) {
    if (name.includes("20x") || name.includes("ultra")) return 200;
    if (name.includes("5x")) return 100;
    if (name.includes(" pro ")) return 20;
    return undefined;
  }
  if (name.startsWith("chatgpt")) {
    const tier = /pro (100|200|500)/.exec(name);
    if (tier) return Number(tier[1]);
    if (name.includes("plus")) return 20;
    if (name.includes(" go ")) return 8;
  }
  return undefined;
}

/** `default_claude_max_20x` and its kin, as the plan name a price can be read from. */
export function claudeTierPlan(tier: string | null | undefined): string | undefined {
  const match = /claude_max_(\d+x)/.exec(tier ?? "");
  if (match) return `Claude Max ${match[1]} Subscription`;
  return tier === "default_claude_ai" ? "Claude Pro Subscription" : undefined;
}

export interface MeterReading {
  readonly driver: string;
  readonly account: string;
  readonly plan: string;
  readonly usageLimits: ServerProviderUsageLimits;
}

/**
 * A week keeps the highest share its meter showed; a reset moves `resetsAt` and starts another.
 * A change of plan rescales the meter, so its first reading replaces the old plan's.
 */
export function recordReadings(
  weeks: ReadonlyArray<UsageQuotaWeek>,
  readings: ReadonlyArray<MeterReading>,
): ReadonlyArray<UsageQuotaWeek> {
  const next = [...weeks];
  let changed = false;
  for (const reading of readings) {
    const provider = PROVIDER_OF_DRIVER[reading.driver];
    if (provider === undefined) continue;
    const monthlyPriceUsd = monthlyPlanPriceUsd(reading.plan);
    if (monthlyPriceUsd === undefined) continue;
    const window = reading.usageLimits.windows.find(
      (candidate) => candidate.kind === "weekly" && candidate.modelIds === undefined,
    );
    const resetsAtMs = Date.parse(window?.resetsAt ?? "");
    // An untouched meter prices nothing, and an idle account's reset moves with the clock.
    if (window === undefined || Number.isNaN(resetsAtMs) || window.usedPercent <= 0) continue;
    const resetsAt = DateTime.formatIso(
      DateTime.makeUnsafe(Math.round(resetsAtMs / 3_600_000) * 3_600_000),
    );
    const accountKey = NodeCrypto.createHash("sha256")
      .update(`${provider} ${reading.account.toLowerCase()}`)
      .digest("base64url")
      .slice(0, 16);
    const read: UsageQuotaWeek = {
      provider,
      accountKey,
      resetsAt,
      usedPercent: window.usedPercent,
      ...(reading.usageLimits.ownShare === undefined
        ? {}
        : {
            ownShare: {
              share: reading.usageLimits.ownShare,
              readAt: reading.usageLimits.checkedAt,
            },
          }),
      monthlyPriceUsd,
      observedAt: reading.usageLimits.checkedAt,
    };
    const index = next.findIndex((week) => isSameQuotaWeek(week, read));
    const previous = next[index];
    if (previous === undefined) {
      next.push(read);
      changed = true;
      continue;
    }
    const usedPercent =
      previous.monthlyPriceUsd === monthlyPriceUsd
        ? Math.max(previous.usedPercent, read.usedPercent)
        : read.usedPercent;
    // Only a hub knows the part, and the provider's own reading of the week comes without it.
    const ownShare = newestOwnShare(previous, read);
    const isLater =
      (previous.observedAt !== undefined &&
        Date.parse(reading.usageLimits.checkedAt) >=
          Date.parse(previous.observedAt) + OBSERVED_STEP_MS) ||
      (previous.ownShare !== undefined &&
        ownShare !== undefined &&
        Date.parse(ownShare.readAt) >= Date.parse(previous.ownShare.readAt) + OBSERVED_STEP_MS);
    if (
      !isLater &&
      previous.usedPercent === usedPercent &&
      previous.ownShare?.share === ownShare?.share &&
      previous.monthlyPriceUsd === monthlyPriceUsd
    ) {
      continue;
    }
    next[index] = {
      ...previous,
      usedPercent,
      ...(ownShare === undefined ? {} : { ownShare }),
      monthlyPriceUsd,
      ...(previous.observedAt === undefined ? {} : { observedAt: read.observedAt }),
    };
    changed = true;
  }
  return changed ? next : weeks;
}

export const readQuotaWeeks = Effect.fn("usageQuota.readQuotaWeeks")(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(stateDir, QUOTA_FILE)).pipe(
    Effect.flatMap(decodeQuotaFile),
    Effect.map((file) => file.weeks),
    Effect.orElseSucceed((): ReadonlyArray<UsageQuotaWeek> => []),
  );
});

/**
 * Adds readings to the record. One with unknown content is moved aside under a name of its own,
 * and one that cannot be opened now fails the write, so past weeks are never overwritten.
 */
export const recordQuota = Effect.fn("usageQuota.recordQuota")(function* (
  stateDir: string,
  readings: ReadonlyArray<MeterReading>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, QUOTA_FILE);
  let weeks: ReadonlyArray<UsageQuotaWeek> = [];
  if (yield* fileSystem.exists(filePath)) {
    const file = yield* decodeQuotaFile(yield* fileSystem.readFileString(filePath)).pipe(
      Effect.option,
    );
    if (Option.isSome(file)) weeks = file.value.weeks;
    else {
      yield* fileSystem.rename(
        filePath,
        `${filePath}.${yield* Clock.currentTimeMillis}.unreadable`,
      );
    }
  }
  const next = recordReadings(weeks, readings);
  if (next === weeks) return;
  yield* writeFileStringAtomically({
    filePath,
    contents: yield* encodeQuotaFile({ weeks: next }),
  });
});

export const layerRecorder = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const sources = yield* UsageLimitSources.UsageLimitSources;
    const environment = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    const writeLock = yield* Semaphore.make(1);

    // Claude's sign-in reports "Max" for both tiers; its account file names the tier.
    const claudeAccount = fileSystem
      .readFileString(path.join(environment.CLAUDE_CONFIG_DIR?.trim() || home, ".claude.json"))
      .pipe(
        Effect.flatMap(decodeClaudeAccountFile),
        Effect.map((file) => file.oauthAccount),
        Effect.orElseSucceed(() => undefined),
      );

    const record = (readings: ReadonlyArray<MeterReading>) =>
      writeLock.withPermit(
        recordQuota(config.stateDir, readings).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("could not record the subscription meter", { cause }),
          ),
        ),
      );

    const recordProviders = Effect.fn("usageQuota.recordProviders")(function* (
      providers: ReadonlyArray<ServerProvider>,
    ) {
      const account = yield* claudeAccount;
      yield* record(
        providers.flatMap((provider): MeterReading[] => {
          const usageLimits = provider.usageLimits;
          const email = provider.auth.email;
          if (usageLimits === undefined || email === undefined) return [];
          const tierPlan =
            provider.driver === "claudeAgent" &&
            account?.emailAddress?.toLowerCase() === email.toLowerCase()
              ? claudeTierPlan(account.organizationRateLimitTier)
              : undefined;
          const plan = tierPlan ?? provider.auth.label;
          return plan === undefined
            ? []
            : [{ driver: provider.driver, account: email, plan, usageLimits }];
        }),
      );
    });

    const recordSources = (snapshots: ReadonlyArray<UsageLimitSourceSnapshot>) =>
      record(
        snapshots.flatMap((snapshot) =>
          snapshot.accounts.flatMap((entry): MeterReading[] =>
            entry.plan === undefined
              ? []
              : [
                  {
                    driver: entry.driver,
                    account: entry.email ?? entry.id,
                    plan: entry.plan,
                    usageLimits: entry.usageLimits,
                  },
                ],
          ),
        ),
      );

    yield* Stream.concat(Stream.fromEffect(registry.getProviders), registry.streamChanges).pipe(
      Stream.runForEach(recordProviders),
      Effect.forkScoped,
    );
    yield* Stream.concat(Stream.fromEffect(sources.current), sources.streamChanges).pipe(
      Stream.runForEach(recordSources),
      Effect.forkScoped,
    );
  }),
);
