import type { EnvironmentId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import { requestCustomSnooze, type SnoozeChoice } from "./customSnoozeDialogStore";
import { pickSnoozePreset, resolveSnoozePresets } from "./Sidebar.snooze";

/**
 * The `thread.snooze` shortcut's picker: the thread menu's snooze presets as
 * a menu of their own, so a snooze is the shortcut, then an arrow and Enter.
 * Resolves to null when the menu is dismissed.
 */
export async function pickSnoozeChoice(
  position: { x: number; y: number },
  timestampFormat: TimestampFormat,
  environmentId: EnvironmentId,
  resolve: MessageResolver,
): Promise<SnoozeChoice | null> {
  const api = readLocalApi();
  if (!api) return null;
  const presets = resolveSnoozePresets(new Date(), timestampFormat, environmentId, resolve);
  const picked = await api.contextMenu.show(
    [
      ...presets.map((preset) => ({
        id: preset.id,
        label: preset.label,
        detail: preset.whenLabel,
      })),
      { id: "custom", label: resolve(msg("Custom…")), separatorBefore: presets.length > 0 },
    ],
    position,
    "keyboard",
  );
  if (picked === null) return null;
  if (picked === "custom") return requestCustomSnooze();
  return pickSnoozePreset(presets, picked, timestampFormat, environmentId, resolve) ?? null;
}
