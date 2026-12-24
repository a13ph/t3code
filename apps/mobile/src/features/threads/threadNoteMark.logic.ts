import type { LinkThreadResult, ThreadContext } from "@t3tools/contracts";

export interface KeptThreadNote {
  readonly key: string;
  readonly value: ThreadContext | null;
}

/**
 * The note to show for a thread after `answer`, undefined while there is none yet. An unavailable
 * answer says nothing about the thread, so what was last shown for that thread stays.
 */
export function keptThreadNote(
  kept: KeptThreadNote,
  key: string,
  answer: LinkThreadResult | undefined,
): KeptThreadNote {
  if (answer === undefined || (answer !== null && "unavailable" in answer)) {
    return kept.key === key ? kept : { key, value: null };
  }
  return kept.key === key && kept.value === answer ? kept : { key, value: answer };
}
