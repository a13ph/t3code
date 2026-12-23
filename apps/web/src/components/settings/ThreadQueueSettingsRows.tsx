import { AfterSettleOrSnooze, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const AFTER_SETTLE_OR_SNOOZE_LABELS: Record<AfterSettleOrSnooze, string> = {
  next: msg("Next thread"),
  oldest_waiting: msg("Oldest waiting"),
};
const isAfterSettleOrSnooze = Schema.is(AfterSettleOrSnooze);

/** How the sidebar's jump numbers show, and which thread opens after a settle or snooze. */
export function ThreadQueueSettingsRows() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <>
      <SettingsRow
        {...setting("always-show-jump-numbers")}
        description={gt`Keep the jump shortcut on the first nine sidebar threads, so you can jump without holding the modifier first.`}
        resetAction={
          settings.sidebarAlwaysShowJumpHints !==
          DEFAULT_UNIFIED_SETTINGS.sidebarAlwaysShowJumpHints ? (
            <SettingResetButton
              ariaLabel={gt`Reset thread numbers to default`}
              onClick={() =>
                updateSettings({
                  sidebarAlwaysShowJumpHints: DEFAULT_UNIFIED_SETTINGS.sidebarAlwaysShowJumpHints,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.sidebarAlwaysShowJumpHints}
            onCheckedChange={(checked) =>
              updateSettings({ sidebarAlwaysShowJumpHints: Boolean(checked) })
            }
            aria-label={gt`Always show thread numbers`}
          />
        }
      />
      <SettingsRow
        {...setting("after-settle-or-snooze")}
        description={
          <T>
            Which thread opens after you settle or snooze the open one. Oldest waiting opens the
            inbox thread that has waited longest for you, also from the thread's own menu while the
            sidebar is shown.
          </T>
        }
        resetAction={
          settings.afterSettleOrSnooze !== DEFAULT_UNIFIED_SETTINGS.afterSettleOrSnooze ? (
            <SettingResetButton
              ariaLabel={gt`Reset after settle or snooze to default`}
              onClick={() =>
                updateSettings({
                  afterSettleOrSnooze: DEFAULT_UNIFIED_SETTINGS.afterSettleOrSnooze,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.afterSettleOrSnooze}
            onValueChange={(value) => {
              if (isAfterSettleOrSnooze(value)) {
                updateSettings({ afterSettleOrSnooze: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-44"
              aria-label={gt`After settle or snooze`}
            >
              <SelectValue>
                {m(AFTER_SETTLE_OR_SNOOZE_LABELS[settings.afterSettleOrSnooze])}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {AfterSettleOrSnooze.literals.map((choice) => (
                <SelectItem hideIndicator key={choice} value={choice}>
                  {m(AFTER_SETTLE_OR_SNOOZE_LABELS[choice])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}
