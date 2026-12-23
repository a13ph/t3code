import { resolvesThreadContext } from "@t3tools/client-runtime/resolved-links";
import type { ScopedThreadRef, ThreadContext } from "@t3tools/contracts";

import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { threadContextLookup } from "../../state/resolvedLinkLookup";
import { useKeptAnswer } from "../files/useNoteLinkLookups";

/**
 * The note a thread belongs to and its handoff chain, as the thread's own server's thread context
 * program says; null for none, or when that server has no such program. An unavailable answer
 * keeps the context last shown, and the shared live-refresh tick asks again while it is shown.
 */
export function useThreadContext(threadRef: ScopedThreadRef): ThreadContext | null {
  const { environments } = useEnvironments();
  const environment = environments.find(
    (candidate) => candidate.environmentId === threadRef.environmentId,
  );
  const asks =
    environment?.connection.phase === "connected" &&
    resolvesThreadContext(environment.serverConfig);
  const result = useEnvironmentQuery(
    asks
      ? threadContextLookup({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );
  const liveKey = asks ? `${threadRef.environmentId}|thread|${threadRef.threadId}` : null;
  return useKeptAnswer<ThreadContext>(result.isSuccess ? result.data : undefined, liveKey, () =>
    result.refresh(),
  );
}
