import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  THREAD_OPEN_COMMAND_PATTERN,
  type KeybindingCommand,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";

import {
  shortcutToKeybindingInput,
  whenAstToExpression,
} from "./components/settings/KeybindingsSettings.logic";
import { shortcutConflictKey } from "./keybindings";

const isThreadOpenCommand = Schema.is(THREAD_OPEN_COMMAND_PATTERN);
const THREAD_OPEN_PREFIX = THREAD_OPEN_COMMAND_PATTERN.parts[0].literal;

/** The command that opens one thread. Null for an id that a keybinding cannot hold. */
export function commandForThread(threadRef: ScopedThreadRef): KeybindingCommand | null {
  const command = `${THREAD_OPEN_PREFIX}${scopedThreadKey(threadRef)}`;
  return isThreadOpenCommand(command) ? command : null;
}

export function threadRefFromOpenCommand(command: string | null): ScopedThreadRef | null {
  if (command === null || !isThreadOpenCommand(command)) return null;
  return parseScopedThreadKey(command.slice(THREAD_OPEN_PREFIX.length));
}

/** A key without Ctrl, Alt or Meta would be typed into the composer, unless it is a function key. */
export function canOpenThreadWithKey(key: string): boolean {
  const shortcut = parseKeybindingShortcut(key);
  if (!shortcut) return false;
  return (
    shortcut.modKey ||
    shortcut.ctrlKey ||
    shortcut.altKey ||
    shortcut.metaKey ||
    /^f\d{1,2}$/.test(shortcut.key)
  );
}

function ruleTarget(rule: ResolvedKeybindingRule): ServerRemoveKeybindingInput {
  const when = whenAstToExpression(rule.whenAst);
  return {
    command: rule.command,
    key: shortcutToKeybindingInput(rule.shortcut),
    ...(when ? { when } : {}),
  };
}

export interface ThreadKeyChange {
  readonly save: ServerUpsertKeybindingInput | null;
  readonly remove: ReadonlyArray<ServerRemoveKeybindingInput>;
}

/**
 * What one server's key file needs so that `key` alone opens the thread. A thread has one key and
 * a key opens one thread, so the key leaves any other thread it was on. A null key only removes.
 */
export function planThreadKeyChange(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  key: string | null,
  platform = navigator.platform,
): ThreadKeyChange {
  const shortcut = key === null ? null : parseKeybindingShortcut(key);
  const conflictKey = shortcut ? shortcutConflictKey(shortcut, platform) : null;
  const own = keybindings.filter((rule) => rule.command === command);
  // A condition added in Settings stays with the thread when its key changes, but not the
  // "false" of an unassigned key.
  const kept = whenAstToExpression(own.at(-1)?.whenAst);
  const when = kept === "false" ? undefined : kept;
  const save: ServerUpsertKeybindingInput | null =
    key === null || conflictKey === null ? null : { command, key, ...(when ? { when } : {}) };
  const remove = keybindings
    .filter(
      (rule) =>
        rule.command === command ||
        (conflictKey !== null &&
          isThreadOpenCommand(rule.command) &&
          shortcutConflictKey(rule.shortcut, platform) === conflictKey),
    )
    .map(ruleTarget)
    .filter(
      (target) =>
        save === null ||
        target.command !== save.command ||
        target.key !== save.key ||
        target.when !== save.when,
    );
  // The server swaps the old rule for the new one in one write.
  const replace = save && remove.find((target) => target.command === command);
  if (!save || !replace) return { save, remove };
  return { save: { ...save, replace }, remove: remove.filter((target) => target !== replace) };
}
