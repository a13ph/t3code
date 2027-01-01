import {
  DEFAULT_MOUSE_GESTURE_SETTINGS,
  MAX_MOUSE_GESTURE_DISTANCE,
  MIN_MOUSE_GESTURE_DISTANCE,
  MOUSE_GESTURE_ACTIONS,
  type MouseGesture,
  type MouseGestureAction,
  type MouseGestureSettings,
} from "@t3tools/contracts";
import { mouseGestureActionLabel } from "@t3tools/client-runtime/mouse-gestures";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  MouseIcon,
  type LucideIcon,
} from "lucide-react";
import type { CSSProperties } from "react";

import {
  updateClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "../../hooks/useSettings";
import { Badge } from "../ui/badge";
import { Kbd } from "../ui/kbd";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const DEFAULTS = DEFAULT_MOUSE_GESTURE_SETTINGS;

const GESTURE_ROWS: ReadonlyArray<{
  readonly gesture: MouseGesture;
  readonly id:
    | "mouse-gesture-click"
    | "mouse-gesture-up"
    | "mouse-gesture-down"
    | "mouse-gesture-left"
    | "mouse-gesture-right";
  readonly arrow: LucideIcon | null;
}> = [
  { gesture: "click", id: "mouse-gesture-click", arrow: null },
  { gesture: "up", id: "mouse-gesture-up", arrow: ArrowUpIcon },
  { gesture: "down", id: "mouse-gesture-down", arrow: ArrowDownIcon },
  { gesture: "left", id: "mouse-gesture-left", arrow: ArrowLeftIcon },
  { gesture: "right", id: "mouse-gesture-right", arrow: ArrowRightIcon },
];

const isGestureAction = (value: unknown): value is MouseGestureAction =>
  MOUSE_GESTURE_ACTIONS.some((action) => action === value);

export function MouseGesturesSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const hydrated = useClientSettingsHydrated();
  const gestures = useClientSettings((settings) => settings.mouseGestures);
  const answers = useClientSettings((settings) => settings.highlighter.actions);
  const update = (patch: Partial<MouseGestureSettings>) =>
    void updateClientSettings({ mouseGestures: { ...gestures, ...patch } });
  const assign = (gesture: MouseGesture, action: MouseGestureAction) =>
    update({ actions: { ...gestures.actions, [gesture]: action } });

  return (
    // A change saves every gesture, so one made on the defaults would replace the saved ones.
    <div className="contents" inert={!hydrated}>
      <SettingsPageContainer>
        <SettingsSection
          id="mouse-gestures-section"
          title={gt`Mouse gestures`}
          description={gt`Hold the middle button on a paragraph or selected text of a reply, drag, and let go. Escape calls it off.`}
        >
          <SettingsRow
            devicePreference
            {...setting("mouse-gestures")}
            resetAction={
              gestures.enabled === DEFAULTS.enabled ? null : (
                <SettingResetButton
                  ariaLabel={gt`Reset mouse gestures to default`}
                  onClick={() => update({ enabled: DEFAULTS.enabled })}
                />
              )
            }
            control={
              <Switch
                checked={gestures.enabled}
                onCheckedChange={(checked) => update({ enabled: Boolean(checked) })}
                aria-label={gt`Use mouse gestures`}
              />
            }
          />
          <SettingsRow
            devicePreference
            {...setting("mouse-gesture-distance")}
            description={gt`How far to drag before it counts as a direction.`}
            resetAction={
              gestures.distance === DEFAULTS.distance ? null : (
                <SettingResetButton
                  ariaLabel={gt`Reset drag distance to default`}
                  onClick={() => update({ distance: DEFAULTS.distance })}
                />
              )
            }
            control={
              <DistanceSlider
                label={gt`Drag distance`}
                value={gestures.distance}
                onChange={(distance) => update({ distance })}
              />
            }
          />
        </SettingsSection>
        <SettingsSection id="mouse-gestures-actions" title={gt`Text of a reply`}>
          {GESTURE_ROWS.map(({ gesture, id, arrow: Arrow }) => {
            const { title, ...row } = setting(id);
            const action = gestures.actions[gesture];
            const custom = action !== DEFAULTS.actions[gesture];
            return (
              <SettingsRow
                key={gesture}
                devicePreference
                {...row}
                title={
                  <span className="flex items-center gap-2">
                    <Kbd variant="outline" aria-hidden="true" className="w-11">
                      <MouseIcon />
                      {Arrow ? <Arrow /> : null}
                    </Kbd>
                    {title}
                    {custom ? (
                      <Badge variant="outline" size="sm">
                        <T context="a changed mouse gesture">Custom</T>
                      </Badge>
                    ) : null}
                  </span>
                }
                resetAction={
                  custom ? (
                    <SettingResetButton
                      ariaLabel={gt`Reset ${{ gesture: title }} to default`}
                      onClick={() => assign(gesture, DEFAULTS.actions[gesture])}
                    />
                  ) : null
                }
                control={
                  <Select
                    value={action}
                    onValueChange={(value) => {
                      if (isGestureAction(value)) assign(gesture, value);
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full sm:w-52"
                      aria-label={gt`Action of ${{ gesture: title }}`}
                    >
                      <SelectValue>{mouseGestureActionLabel(action, answers, m)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {MOUSE_GESTURE_ACTIONS.map((option) => (
                        <SelectItem key={option} hideIndicator value={option}>
                          {mouseGestureActionLabel(option, answers, m)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
            );
          })}
        </SettingsSection>
      </SettingsPageContainer>
    </div>
  );
}

function DistanceSlider(props: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
}) {
  const { label, onChange, value } = props;
  const progress =
    (value - MIN_MOUSE_GESTURE_DISTANCE) /
    (MAX_MOUSE_GESTURE_DISTANCE - MIN_MOUSE_GESTURE_DISTANCE);
  return (
    <div className="flex w-full items-center gap-3 sm:w-52">
      <output
        className="min-w-14 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium text-foreground tabular-nums"
        htmlFor="mouse-gesture-distance-slider"
      >
        {value} px
      </output>
      <input
        id="mouse-gesture-distance-slider"
        type="range"
        className="settings-slider min-w-0 flex-1"
        aria-label={label}
        min={MIN_MOUSE_GESTURE_DISTANCE}
        max={MAX_MOUSE_GESTURE_DISTANCE}
        step={1}
        value={value}
        style={
          {
            "--settings-slider-progress": `${progress * 100}%`,
            "--settings-slider-fill-offset": `${0.5 - progress}rem`,
          } as CSSProperties
        }
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
    </div>
  );
}
