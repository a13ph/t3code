import type { UsageSource } from "@t3tools/contracts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  formatRelativeHourShort as formatRelativeHourShortWith,
  formatUsd,
  usageSourceMessages as usageSourceMessagesWith,
} from "./usageFormat.ts";
import type { CostQuality, PlanCost, UsageContractMismatch } from "./usageMerge.ts";

/** @public */
export function formatCacheSavings(quality: CostQuality, resolve: M, locale: string): string {
  if (quality.cacheSavingsStatus === "unavailable") return resolve(msg("Unavailable"));
  const amount = formatUsd(quality.cacheSavingsUsd, locale);
  return quality.cacheSavingsStatus === "partial" ? resolve(msg`${{ amount }} (partial)`) : amount;
}

/** What the cost total is made of, for the line under it. @public */
export function formatCostBasis(planCost: PlanCost | null, resolve: M, locale: string): string {
  if (planCost === null) return resolve(msg("API estimate"));
  const api = formatUsd(planCost.apiCostUsd, locale);
  const parts = [resolve(msg`share of plan used`), resolve(msg`${{ api }} at API prices`)];
  if (planCost.estimatedUsd >= 0.01) {
    const estimated = formatUsd(planCost.estimatedUsd, locale);
    parts.push(resolve(msg`${{ estimated }} estimated`));
  }
  if (planCost.unconvertedUsd >= 0.01) {
    const unconverted = formatUsd(planCost.unconvertedUsd, locale);
    parts.push(resolve(msg`${{ unconverted }} at API price, no plan reading`));
  }
  return parts.join(" · ");
}

/** @public */
export function usageSourceMessages(
  sources: readonly UsageSource[],
  resolve: M = mSource,
): readonly string[] {
  return usageSourceMessagesWith(sources, (count) =>
    resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} malformed or inconsistent usage record was skipped; usage may be incomplete.`,
          other: part`${{ count }} malformed or inconsistent usage records were skipped; usage may be incomplete.`,
        },
      )}`,
    ),
  );
}

/** @public */
export function formatUsageContractMismatch(
  environmentLabel: string,
  mismatch: Pick<UsageContractMismatch, "direction">,
  resolve: M = mSource,
): string {
  return mismatch.direction === "serverBehind"
    ? resolve(
        msg`${{ environment: environmentLabel }} runs an older server version and is excluded from totals.`,
      )
    : resolve(
        msg`This client is older than the server on ${{ environment: environmentLabel }}; its usage is excluded from totals.`,
      );
}

/** @public */
export function formatRelativeHourShort(
  hourStart: string,
  relativeTo: string,
  timeZone?: string,
  hour12 = true,
  resolve: M = mSource,
  locale?: string,
): string {
  return formatRelativeHourShortWith(
    hourStart,
    relativeTo,
    timeZone,
    hour12,
    (hour, daysAgo) =>
      daysAgo === 0 ? resolve(msg`${{ hour }} today`) : resolve(msg`${{ hour }} yesterday`),
    locale,
  );
}
