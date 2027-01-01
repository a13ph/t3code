import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageAccessRequest,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSummary,
} from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";

import { withoutUsageProviders } from "./usage.ts";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";

/** One environment's answer for a usage window, as a usage page lists it. */
export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned: boolean;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
  /** The answer to `planUsageInput`; for an environment that is off, its last one. */
  readonly planUsage: UsageSummary | null;
}

/**
 * No answer to `planUsageInput` yet. Costs shown now would be at API price and drop once it comes,
 * so a page counts the environment as not reported until then.
 */
export function awaitsPlanUsage<E>(plan: AsyncResult.AsyncResult<UsageSummary, E> | null): boolean {
  return plan?._tag === "Initial" && plan.waiting;
}

type UsageAnswer = Pick<
  EnvironmentUsageStatus,
  "environmentId" | "label" | "isConnected" | "canReadDiagnostics" | "summary" | "planUsage"
>;

/**
 * Adds up the environments that answered; `keepBucket` narrows each answer first. `known` are all
 * environments, picked or not: together they used the subscription's weeks.
 */
export function mergeAnsweredUsage(
  environments: readonly UsageAnswer[],
  known: readonly UsageAnswer[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION, {
    environments: known.flatMap(({ environmentId, label, planUsage }) =>
      planUsage === null ? [] : [{ environmentId, label, summary: planUsage }],
    ),
    // An environment that refuses this session stays out: it would mark every cost for good.
    incomplete: known.some(
      (environment) =>
        environment.planUsage === null &&
        (environment.canReadDiagnostics || !environment.isConnected),
    ),
  });
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

/** The selected environments (all for `null`) and their merged usage without hidden providers. */
export function selectEnvironmentUsage(
  environments: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
) {
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) => selectedEnvironmentIds.has(environment.environmentId));
  return {
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
    selectedEnvironments,
    merged: mergeAnsweredUsage(
      withoutUsageProviders(selectedEnvironments, hiddenProviders),
      environments,
    ),
  };
}
