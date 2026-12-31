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

export function newestOwnShare(a: UsageQuotaWeek, b: UsageQuotaWeek): UsageQuotaWeek["ownShare"] {
  if (a.ownShare === undefined || b.ownShare === undefined) return a.ownShare ?? b.ownShare;
  return Date.parse(a.ownShare.readAt) > Date.parse(b.ownShare.readAt) ? a.ownShare : b.ownShare;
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
    const ownShare = newestOwnShare(other, week);
    const { observedAt: _, ...rest } = top;
    const read = { ...rest, ...(ownShare === undefined ? {} : { ownShare }) };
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
    const weekApiUsd = inWeek.reduce((sum, [, cost]) => sum + cost, 0);
    const usedShare = (week.usedPercent / 100) * (week.ownShare?.share ?? 1);
    const factor = Math.min((weekUsd * usedShare) / apiUsd, weekUsd / weekApiUsd);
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

  const guesses = new Map<UsageProviderKind, Map<string, number>>();
  for (const provider of new Set(joined.map((week) => week.provider))) {
    const days = apiByDay.get(provider) ?? new Map<string, number>();
    const paid = paidByDay.get(provider) ?? new Map<string, { usd: number }>();
    let paidUsd = 0;
    let apiUsd = 0;
    for (const [day, { usd }] of paid) {
      paidUsd += usd;
      apiUsd += days.get(day) ?? 0;
    }
    // Without use in a recorded week there is no rate yet, only the plan's price. Nor is there one
    // while a hub has not counted this user's first calls of the week and sends a part of 0.
    const average = paidUsd > 0 ? paidUsd / apiUsd : 1;

    const recorded = joined
      .filter((week) => week.provider === provider)
      .map((week) => ({ ...week, startMs: Date.parse(week.resetsAt) - WEEK_MS }));
    const firstStartMs = Math.min(...recorded.map((week) => week.startMs));
    const unread = new Map<number, [day: string, cost: number][]>();
    for (const [day, cost] of days) {
      if (paid.has(day)) continue;
      const index = Math.floor((Date.parse(`${day}T12:00:00Z`) - firstStartMs) / WEEK_MS);
      unread.set(index, [...(unread.get(index) ?? []), [day, cost]]);
    }

    // The average can rest on one day whose use these servers hardly saw. A plan costs its price
    // however much it is used, so a guessed week comes to no more than the nearest recorded one.
    const guess = new Map<string, number>();
    for (const [index, week] of unread) {
      const startMs = firstStartMs + index * WEEK_MS;
      const distance = (other: { startMs: number }) => Math.abs(other.startMs - startMs);
      const nearest = recorded.reduce((a, b) => (distance(b) < distance(a) ? b : a));
      const prices = new Map<string, number>();
      for (const other of recorded) {
        if (Math.abs(other.startMs - nearest.startMs) >= WEEK_MS) continue;
        const price = Math.max(prices.get(other.accountKey) ?? 0, other.monthlyPriceUsd);
        prices.set(other.accountKey, price);
      }
      const weekUsd = [...prices.values()].reduce((a, b) => a + b, 0) / WEEKS_PER_MONTH;
      const weekApiUsd = week.reduce((sum, [, cost]) => sum + cost, 0);
      const factor = weekApiUsd > 0 ? Math.min(average, weekUsd / weekApiUsd) : average;
      for (const [day] of week) guess.set(day, factor);
    }
    guesses.set(provider, guess);
  }

  return (provider, day) => {
    const paid = paidByDay.get(provider)?.get(day);
    if (paid !== undefined) {
      const api = apiByDay.get(provider)?.get(day) ?? 0;
      return { factor: api > 0 ? paid.usd / api : 0, estimated: paid.estimated };
    }
    const factor = guesses.get(provider)?.get(day);
    return factor === undefined ? undefined : { factor, estimated: true };
  };
}
