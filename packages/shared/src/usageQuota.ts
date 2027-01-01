// Turns API-price cost into the share of the subscription it used.
import type { UsageProviderKind, UsageQuotaWeek } from "@t3tools/contracts";

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;
const WEEKS_PER_MONTH = 365.25 / 12 / 7;

export interface PlanUsage {
  readonly weeks: readonly UsageQuotaWeek[];
  /** API-price cost of the recorded weeks, from everything that shares the plan. */
  readonly costs: readonly {
    readonly provider: UsageProviderKind;
    readonly day: string;
    readonly costUsd: number;
  }[];
  /** When the newest of the costs was read. */
  readonly readAtMs: number;
  /** Up to here nothing that shares the plan is missing from the costs. */
  readonly completeUntilMs: number;
}

export interface CostRate {
  /** Subscription dollars per API-price dollar. */
  readonly factor: number;
  /** The meter reading does not settle the day, so the factor is a best guess. */
  readonly estimated: boolean;
}

/** Providers jitter the reset instant by seconds, so two reads of one week can round apart. */
export function isSameQuotaWeek(a: UsageQuotaWeek, b: UsageQuotaWeek): boolean {
  return (
    a.provider === b.provider &&
    a.accountKey === b.accountKey &&
    Math.abs(Date.parse(a.resetsAt) - Date.parse(b.resetsAt)) <= HOUR_MS
  );
}

/** Servers read one meter at different times; it only climbs within a week, unless the plan changes. */
function joinWeeks(weeks: readonly UsageQuotaWeek[]): readonly UsageQuotaWeek[] {
  const joined: UsageQuotaWeek[] = [];
  for (const week of weeks) {
    if (Number.isNaN(Date.parse(week.resetsAt))) continue;
    const index = joined.findIndex((other) => isSameQuotaWeek(other, week));
    const other = joined[index];
    if (other === undefined) {
      joined.push(week);
      continue;
    }
    const isTop =
      week.monthlyPriceUsd === other.monthlyPriceUsd
        ? week.usedPercent > other.usedPercent
        : Date.parse(week.observedAt ?? "") > Date.parse(other.observedAt ?? "");
    const top = isTop ? week : other;
    const { observedAt: _, ...read } = top;
    joined[index] =
      week.observedAt === undefined || other.observedAt === undefined
        ? read
        : {
            ...read,
            observedAt:
              Date.parse(week.observedAt) > Date.parse(other.observedAt)
                ? week.observedAt
                : other.observedAt,
          };
  }
  return joined;
}

/** Undefined for a provider whose meter was never read: its cost stays at API price. */
export function subscriptionRates({
  weeks,
  costs,
  readAtMs,
  completeUntilMs,
}: PlanUsage): (provider: UsageProviderKind, day: string) => CostRate | undefined {
  const apiByDay = new Map<UsageProviderKind, Map<string, number>>();
  for (const cost of costs) {
    let days = apiByDay.get(cost.provider);
    if (days === undefined) apiByDay.set(cost.provider, (days = new Map()));
    days.set(cost.day, (days.get(cost.day) ?? 0) + cost.costUsd);
  }

  const joined = joinWeeks(weeks);
  const paidByDay = new Map<UsageProviderKind, Map<string, { usd: number; estimated: boolean }>>();
  for (const week of joined) {
    const days = apiByDay.get(week.provider);
    if (days === undefined) continue;
    const sameProvider = joined.filter((other) => other.provider === week.provider);
    const resetsAtMs = Date.parse(week.resetsAt);
    const startMs = resetsAtMs - WEEK_MS;
    // An early reset ends a week where the following one starts.
    const endMs = Math.min(
      resetsAtMs,
      ...sameProvider
        .filter((other) => other.accountKey === week.accountKey)
        .map((other) => Date.parse(other.resetsAt) - WEEK_MS)
        .filter((otherStartMs) => otherStartMs > startMs),
    );
    // A day belongs to the week that holds its noon.
    const inWeek = [...days].filter(([day]) => {
      const noonMs = Date.parse(`${day}T12:00:00Z`);
      return noonMs >= startMs && noonMs < endMs;
    });
    const observedMs = week.observedAt === undefined ? endMs : Date.parse(week.observedAt);
    const newestMs = Math.min(endMs, readAtMs) - HOUR_MS;
    // Usage went on after the last reading, so the later days take the rate of the earlier ones.
    const stale = observedMs < newestMs;
    const metered = stale
      ? inWeek.filter(([day]) => Date.parse(`${day}T00:00:00Z`) < observedMs)
      : inWeek;
    const apiUsd = metered.reduce((sum, [, cost]) => sum + cost, 0);
    if (apiUsd <= 0) continue;
    // A week cut short was paid for only as long as it ran.
    const weekUsd = (week.monthlyPriceUsd / WEEKS_PER_MONTH) * ((endMs - startMs) / WEEK_MS);
    const factor = (weekUsd * (week.usedPercent / 100)) / apiUsd;
    // Usage does not name its account, so with two of them the split between them is unknown.
    const estimated =
      stale ||
      completeUntilMs < newestMs ||
      sameProvider.some((other) => other.accountKey !== week.accountKey);
    let paid = paidByDay.get(week.provider);
    if (paid === undefined) paidByDay.set(week.provider, (paid = new Map()));
    for (const [day, cost] of inWeek) {
      const other = paid.get(day);
      paid.set(day, {
        usd: (other?.usd ?? 0) + cost * factor,
        estimated: estimated || other?.estimated === true,
      });
    }
  }

  const averages = new Map<UsageProviderKind, number>();
  for (const [provider, paid] of paidByDay) {
    let paidUsd = 0;
    let apiUsd = 0;
    for (const [day, { usd }] of paid) {
      paidUsd += usd;
      apiUsd += apiByDay.get(provider)?.get(day) ?? 0;
    }
    if (apiUsd > 0) averages.set(provider, paidUsd / apiUsd);
  }

  return (provider, day) => {
    const average = averages.get(provider);
    if (average === undefined) return undefined;
    const paid = paidByDay.get(provider)?.get(day);
    const api = apiByDay.get(provider)?.get(day);
    return paid !== undefined && api !== undefined && api > 0
      ? { factor: paid.usd / api, estimated: paid.estimated }
      : { factor: average, estimated: true };
  };
}
