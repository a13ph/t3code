import { useAtomValue } from "@effect/atom-react";
import {
  planUsageInput,
  refreshUsage,
  usageSummaryInput,
  withoutUsageProviders,
} from "@t3tools/client-runtime/state/usage";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { awaitsPlanUsage, mergeAnsweredUsage } from "@t3tools/client-runtime/state/usage-selection";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { AsyncResult, Atom } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import { useMemo } from "react";

import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, readEnvironmentScope, serverEnvironment } from "./server.ts";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
  /** The answer to `planUsageInput`; for an environment that is off, its last one. */
  readonly planUsage: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
      const label = presentation.entry.target.label;
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        // English: useUsage resolves it, and this atom outlives a language switch.
        mSource,
      );
      const plan =
        access.canReadDiagnostics || !isConnected
          ? get(
              // The scope makes each window check the plan's answer for age when it opens.
              serverEnvironment.usageSummary(
                { environmentId, input: planUsageInput(input) },
                windowKey,
              ),
            )
          : null;
      const planUsage = plan === null ? null : AsyncResult.getOrElse(plan, () => null);
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label,
          isConnected,
          ...access,
          summary: null,
          planUsage,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      const unpriced = isConnected && awaitsPlanUsage(plan);
      statuses.push({
        environmentId,
        label,
        isPending: result.waiting || unpriced,
        isConnected,
        canReadDiagnostics: true,
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary: unpriced ? null : summary,
        planUsage,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`nitro:usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

const usageEnvironmentsOnlyAtom = Atom.make((get): readonly EnvironmentUsageStatus[] => {
  const statuses: EnvironmentUsageStatus[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    statuses.push({
      environmentId,
      label: presentation.entry.target.label,
      isPending: false,
      isConnected: presentation.connection.phase === "connected",
      canReadDiagnostics: false,
      error: null,
      summary: null,
      planUsage: null,
    });
  }
  return statuses;
}).pipe(Atom.withLabel("nitro:usage:environments-only"));

const readableIds = (environments: readonly EnvironmentUsageStatus[]) =>
  environments
    .filter(
      (environment) =>
        environment.canReadDiagnostics &&
        readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
    )
    .map(({ environmentId }) => environmentId);

const EMPTY_MERGED_USAGE = mergeAnsweredUsage([], []);

/** Usage for `input` from every selected environment, merged like the other clients. */
export function useUsage(
  input: UsageSummaryInput | null,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  enabled = true,
): UsageView {
  const active = enabled && input !== null;
  const windowKey = active
    ? JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution: input.resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      })
    : "";
  const messages = useMessages();
  const markedEnvironments = useAtomValue(
    active ? usageByWindowAtom(windowKey) : usageEnvironmentsOnlyAtom,
  );
  const environments = useMemo(
    () =>
      markedEnvironments.map((environment) =>
        environment.error === null
          ? environment
          : { ...environment, error: messages(environment.error) },
      ),
    [markedEnvironments, messages],
  );
  const selectedEnvironments = useMemo(
    () =>
      withoutUsageProviders(
        selectedEnvironmentIds === null
          ? environments
          : environments.filter(({ environmentId }) => selectedEnvironmentIds.has(environmentId)),
        hiddenProviders,
      ),
    [environments, selectedEnvironmentIds, hiddenProviders],
  );
  const merged = useMemo(() => {
    if (!active) return EMPTY_MERGED_USAGE;
    return mergeAnsweredUsage(selectedEnvironments, environments);
  }, [active, selectedEnvironments, environments]);

  const refresh = (nextInput?: UsageSummaryInput) => {
    const resolved = nextInput ?? input;
    if (resolved === null) return Promise.resolve();
    return refreshUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: readableIds(selectedEnvironments),
      knownEnvironmentIds: readableIds(environments),
      input: resolved,
    });
  };

  const answered = selectedEnvironments.some((environment) => environment.summary !== null);
  const stillReporting = selectedEnvironments.some(
    (environment) => environment.summary === null && environment.error === null,
  );
  return {
    merged,
    environments,
    selectedEnvironments,
    isPending: !answered && stillReporting,
    refresh,
  };
}
