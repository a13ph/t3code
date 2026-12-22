import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { MODAL_SELECTOR } from "../components/recentThreads/RecentThreadSwitcher";
import { resolveShortcutCommand, type ShortcutMatchContext } from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { eventDocument } from "../lib/ownerWindow";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { primaryServerKeybindingsAtom } from "../state/server";
import { threadRefFromOpenCommand } from "../threadOpenKeys";
import { revealThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { blockConfirmationShortcut, registerCommands } from "./dispatcher";

let openedByKey: string | null = null;

/**
 * Whether a key opened this thread and its page has yet to find it. Answers yes once. The page
 * also takes it when it finds the thread, so a later archive is not reported as a dead key.
 */
export function takeThreadOpenedByKey(threadRef: ScopedThreadRef): boolean {
  if (openedByKey !== scopedThreadKey(threadRef)) return false;
  openedByKey = null;
  return true;
}

/**
 * Opens the thread a key was set for, wherever the list keeps it: snoozed, settled or unpinned
 * threads open as they are. Capture phase, so the key also leaves the terminal and the composer.
 */
export function registerThreadOpenShortcuts(
  router: Pick<AnyRouter, "navigate">,
  options: {
    readonly view?: Window;
    readonly context?: () => Partial<ShortcutMatchContext>;
  } = {},
): () => void {
  return registerCommands(
    {},
    {
      capture: true,
      ...(options.view ? { view: options.view } : {}),
      onKeyDown: (event) => {
        if (event.isComposing || event.keyCode === 229) return false;
        const command = resolveShortcutCommand(
          event,
          appAtomRegistry.get(primaryServerKeybindingsAtom),
          {
            matchCommand: (candidate) => threadRefFromOpenCommand(candidate) !== null,
            readContext: () => {
              const doc = eventDocument(event);
              return {
                terminalFocus: isTerminalFocused(doc),
                previewFocus: isPreviewFocused(doc),
                editableFocus: isEditableFocused(event.target),
                modelPickerOpen: isModelPickerOpen(doc),
                ...options.context?.(),
              };
            },
          },
        );
        const threadRef = threadRefFromOpenCommand(command);
        if (threadRef === null || isCommandPaletteOpen(options.view)) return false;
        if (blockConfirmationShortcut(event)) return true;
        if (eventDocument(event).querySelector(MODAL_SELECTOR) !== null) return false;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat || revealThreadPopout(threadRef)) return true;
        useThreadSelectionStore.getState().clearSelection();
        openedByKey = readThreadShell(threadRef) === null ? scopedThreadKey(threadRef) : null;
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
        return true;
      },
    },
  );
}
