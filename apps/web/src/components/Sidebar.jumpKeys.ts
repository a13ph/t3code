import type { KeybindingCommand } from "@t3tools/contracts";

type ThreadQueueJumpCommand = "thread.jumpLast" | "thread.jumpFirstUnpinned";

export function isThreadQueueJumpCommand(
  command: KeybindingCommand | null,
): command is ThreadQueueJumpCommand {
  return command === "thread.jumpLast" || command === "thread.jumpFirstUnpinned";
}

/**
 * The digit each of the first nine rows shows when jump numbers are always
 * on. A row gets one only while its jump command has a shortcut, so the
 * digit never promises a key that does nothing.
 */
export function buildThreadJumpNumbers(
  orderedThreadKeys: readonly string[],
  jumpLabelByKey: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const numbers = new Map<string, string>();
  for (const [index, threadKey] of orderedThreadKeys.slice(0, 9).entries()) {
    if (jumpLabelByKey.has(threadKey)) numbers.set(threadKey, String(index + 1));
  }
  return numbers;
}

/**
 * The thread the "last chat" shortcuts open: the bottom card of the queue
 * (pinned, then active threads; never working, snoozed or settled ones),
 * which in time order is the oldest thread waiting on the user. The thread
 * being left is skipped, so the shortcut always moves somewhere else.
 */
export function resolveLastQueueThreadKey(input: {
  queueThreadKeys: readonly string[];
  leavingThreadKey: string | null;
}): string | null {
  for (let index = input.queueThreadKeys.length - 1; index >= 0; index -= 1) {
    const threadKey = input.queueThreadKeys[index];
    if (threadKey !== undefined && threadKey !== input.leavingThreadKey) return threadKey;
  }
  return null;
}

/**
 * The thread order the jump-to-last shortcuts walk: the list's usual order, so they
 * land where they would with the waiting-first order off.
 */
export function resolveSidebarQueueThreadKeys(input: {
  readonly waitingFirst: boolean;
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly usualPinnedKeys: readonly string[];
  readonly usualActiveKeys: readonly string[];
}): string[] {
  return input.waitingFirst
    ? [...input.usualPinnedKeys, ...input.usualActiveKeys]
    : [...input.pinnedKeys, ...input.activeKeys];
}

/**
 * The scope a "filter to project N" shortcut sets. N counts the picker's project rows,
 * so pinned projects take the low numbers. Pressing the key of the only scoped project
 * returns to all projects. Null when no project sits at N.
 */
export function resolveProjectScopeJumpKeys(input: {
  readonly projectKeys: readonly string[];
  readonly scopeKeys: readonly string[];
  readonly index: number;
}): readonly string[] | null {
  const key = input.projectKeys[input.index];
  if (key === undefined) return null;
  return input.scopeKeys.length === 1 && input.scopeKeys[0] === key ? [] : [key];
}
