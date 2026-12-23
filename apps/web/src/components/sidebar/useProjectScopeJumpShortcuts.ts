import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useStableCallback } from "../../hooks/useStableCallback";
import { projectScopeJumpIndexFromCommand, resolveShortcutCommand } from "../../keybindings";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../../shortcuts/dispatcher";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { resolveProjectScopeJumpKeys } from "../Sidebar.jumpKeys";
import { threadShortcutContext } from "../Sidebar.logic";

/**
 * "Filter to project N" counts the picker's project rows; the key of the only scoped
 * project returns to all projects. Bubble phase, like thread jumps.
 */
export function useProjectScopeJumpShortcuts(input: {
  readonly router: AnyRouter;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly setProjectScopeKeys: (keys: readonly string[]) => void;
}) {
  const {
    router,
    keybindings,
    routeThreadRef,
    scopeGroups,
    projectScopeKeys,
    setProjectScopeKeys,
  } = input;
  const onProjectScopeJumpKeyDown = useStableCallback((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
      return;
    }
    if (isInsideKeybindingCapture(event.target)) return;
    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      // Every command counts, so the usage page's period keys win on that page.
      readContext: () => ({
        ...threadShortcutContext(routeThreadRef),
        usagePageOpen: router.state.location.pathname === "/usage",
      }),
    });
    const index = projectScopeJumpIndexFromCommand(command ?? "");
    if (index === null) return;
    const nextKeys = resolveProjectScopeJumpKeys({
      projectKeys: scopeGroups.map((project) => project.projectKey),
      scopeKeys: projectScopeKeys,
      index,
    });
    if (nextKeys === null) return;
    if (blockConfirmationShortcut(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setProjectScopeKeys(nextKeys);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for the project filter shortcuts
  useEffect(() => {
    window.addEventListener("keydown", onProjectScopeJumpKeyDown);
    return () => window.removeEventListener("keydown", onProjectScopeJumpKeyDown);
  }, [onProjectScopeJumpKeyDown]);
}
