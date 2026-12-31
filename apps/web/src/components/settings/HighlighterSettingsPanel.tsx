import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  MAX_HIGHLIGHT_STRENGTH,
  MAX_HIGHLIGHTER_SIZE,
  MIN_HIGHLIGHT_STRENGTH,
  MIN_HIGHLIGHTER_SIZE,
  type HighlighterSettings,
  type QuickAnswer,
  type QuickAnswerAction,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { useState, type CSSProperties, type ReactNode } from "react";

import {
  updateHighlighter,
  useClientSettings,
  useClientSettingsHydrated,
} from "../../hooks/useSettings";
import {
  highlightBackground,
  THEME_HIGHLIGHT_COLORS,
  type HighlightKind,
} from "../../lib/highlighterStyle";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import {
  quickAnswerWordOwner,
  type QuickAnswerWordsEdit,
  withDefaultQuickAnswer,
  withQuickAnswerComment,
  withQuickAnswerSynonyms,
} from "./HighlighterSettings.logic";
import { CustomColorPanel } from "./ProviderAccentColorPicker";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const DEFAULTS = DEFAULT_HIGHLIGHTER_SETTINGS;
const MAX_WORD_LENGTH = 60;
const MAX_SIGN_LENGTH = 4;

/** Where each action's button stands. */
const PLACE_LABELS: Readonly<Record<QuickAnswer, string | Msg>> = {
  yes: msg({ context: "place of a button" })`Up`,
  no: msg({ context: "place of a button" })`Down`,
  explain: msg({ context: "place of a button" })`Left`,
  later: msg({ context: "place of a button" })`Right`,
};

const ACTION_ROWS = [
  ["yes", "highlighter-up"],
  ["no", "highlighter-down"],
  ["explain", "highlighter-left"],
  ["later", "highlighter-right"],
] as const;

/** Where the picker starts while a colour follows the theme. */
const PICKER_START: Readonly<Record<HighlightKind, string>> = {
  plain: "#737373",
  yes: "#10b981",
  no: "#fb414a",
  explain: "#f59e0b",
  later: "#3b82f6",
};

export function HighlighterSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const hydrated = useClientSettingsHydrated();
  const highlighter = useClientSettings((settings) => settings.highlighter);
  const update = (patch: Partial<HighlighterSettings>) =>
    void updateHighlighter((current) => ({ ...current, ...patch }));
  const updateAction = (answer: QuickAnswer, patch: Partial<QuickAnswerAction>) =>
    void updateHighlighter((current) => ({
      ...current,
      actions: { ...current.actions, [answer]: { ...current.actions[answer], ...patch } },
    }));
  const [refused, setRefused] = useState<{
    readonly answer: QuickAnswer;
    readonly taken: QuickAnswerWordsEdit["taken"];
  } | null>(null);
  const updateWords = (
    answer: QuickAnswer,
    edit: (actions: HighlighterSettings["actions"]) => QuickAnswerWordsEdit,
  ) =>
    void updateHighlighter((current) => {
      const { actions, taken } = edit(current.actions);
      setRefused({ answer, taken });
      return { ...current, actions };
    });

  return (
    <div className="contents" inert={!hydrated}>
      <SettingsPageContainer>
        <SettingsSection
          id="highlighter"
          title={gt`Buttons`}
          description={gt`Shown around a number, bullet or paragraph of a reply.`}
        >
          <SettingsRow
            devicePreference
            {...setting("highlighter-size")}
            resetAction={
              highlighter.size === DEFAULTS.size ? null : (
                <SettingResetButton
                  ariaLabel={gt`Reset button size to default`}
                  onClick={() => update({ size: DEFAULTS.size })}
                />
              )
            }
            control={
              <PercentSlider
                id="highlighter-size-slider"
                label={gt`Button size`}
                value={highlighter.size}
                min={MIN_HIGHLIGHTER_SIZE}
                max={MAX_HIGHLIGHTER_SIZE}
                onChange={(size) => update({ size })}
              />
            }
          />
          {ACTION_ROWS.map(([answer, id]) => {
            const place = m(PLACE_LABELS[answer]);
            const { actions } = highlighter;
            return (
              <SettingsRow
                key={answer}
                devicePreference
                {...setting(id)}
                resetAction={
                  Equal.equals(actions[answer], DEFAULTS.actions[answer]) ? null : (
                    <SettingResetButton
                      ariaLabel={gt`Reset ${{ place }} button to default`}
                      onClick={() =>
                        updateWords(answer, (latest) => withDefaultQuickAnswer(latest, answer))
                      }
                    />
                  )
                }
                control={
                  <Switch
                    checked={actions[answer].shown}
                    onCheckedChange={(checked) => updateAction(answer, { shown: Boolean(checked) })}
                    aria-label={gt`Show the ${{ place }} button`}
                  />
                }
              >
                <ActionFields
                  answer={answer}
                  place={place}
                  highlighter={highlighter}
                  taken={(refused?.answer === answer ? refused.taken : []).filter(
                    ({ word, owner }) => quickAnswerWordOwner(actions, answer, word) === owner,
                  )}
                  onChange={(patch) => updateAction(answer, patch)}
                  onWordsChange={(edit) => updateWords(answer, edit)}
                />
              </SettingsRow>
            );
          })}
        </SettingsSection>
        <SettingsSection id="highlighter-highlights" title={gt`Highlights`}>
          <SettingsRow
            devicePreference
            {...setting("highlighter-plain")}
            description={gt`Cited text whose comment is not one of the actions.`}
            resetAction={
              highlighter.plainColor === DEFAULTS.plainColor &&
              highlighter.plainStrength === DEFAULTS.plainStrength ? null : (
                <SettingResetButton
                  ariaLabel={gt`Reset plain highlight to default`}
                  onClick={() =>
                    update({
                      plainColor: DEFAULTS.plainColor,
                      plainStrength: DEFAULTS.plainStrength,
                    })
                  }
                />
              )
            }
            control={
              <div className="flex w-full items-center gap-3 sm:w-auto">
                <Sample highlighter={highlighter} kind="plain" />
                <ColorButton
                  label={gt`Plain highlight color`}
                  kind="plain"
                  color={highlighter.plainColor}
                  onChange={(plainColor) => update({ plainColor })}
                />
                <PercentSlider
                  id="highlighter-plain-strength"
                  label={gt`Plain highlight strength`}
                  value={highlighter.plainStrength}
                  min={MIN_HIGHLIGHT_STRENGTH}
                  max={MAX_HIGHLIGHT_STRENGTH}
                  onChange={(plainStrength) => update({ plainStrength })}
                />
              </div>
            }
          />
          <SettingsRow
            devicePreference
            {...setting("highlighter-strength")}
            description={gt`How strongly the four action colors tint cited text.`}
            resetAction={
              highlighter.answerStrength === DEFAULTS.answerStrength ? null : (
                <SettingResetButton
                  ariaLabel={gt`Reset action highlight strength to default`}
                  onClick={() => update({ answerStrength: DEFAULTS.answerStrength })}
                />
              )
            }
            control={
              <PercentSlider
                id="highlighter-answer-strength"
                label={gt`Action highlight strength`}
                value={highlighter.answerStrength}
                min={MIN_HIGHLIGHT_STRENGTH}
                max={MAX_HIGHLIGHT_STRENGTH}
                onChange={(answerStrength) => update({ answerStrength })}
              />
            }
          />
        </SettingsSection>
      </SettingsPageContainer>
    </div>
  );
}

function ActionFields(props: {
  readonly answer: QuickAnswer;
  readonly place: string;
  readonly highlighter: HighlighterSettings;
  /** Words just refused, since another action still has them. */
  readonly taken: QuickAnswerWordsEdit["taken"];
  readonly onChange: (patch: Partial<QuickAnswerAction>) => void;
  readonly onWordsChange: (
    edit: (actions: HighlighterSettings["actions"]) => QuickAnswerWordsEdit,
  ) => void;
}) {
  const { answer, highlighter, onChange, onWordsChange, place, taken } = props;
  const gt = useGT();
  const m = useMessages();
  const { actions } = highlighter;
  const action = actions[answer];
  const change = onChange;
  return (
    <div className="grid gap-2 py-2.5">
      <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-end gap-3 sm:grid-cols-[4rem_8rem_minmax(0,1fr)_2rem_5rem]">
        <Field label={gt({ context: "character shown on a button" })`Sign`}>
          <DraftInput
            nativeInput
            size="sm"
            maxLength={MAX_SIGN_LENGTH}
            aria-label={gt`Sign of the ${{ place }} button`}
            value={action.sign}
            onCommit={(sign) => change({ sign: sign.trim() || DEFAULTS.actions[answer].sign })}
          />
        </Field>
        <Field label={gt({ context: "comment that a button writes" })`Writes`}>
          <DraftInput
            nativeInput
            size="sm"
            maxLength={MAX_WORD_LENGTH}
            aria-label={gt`Comment the ${{ place }} button writes`}
            value={action.comment}
            onCommit={(text) =>
              onWordsChange((latest) => withQuickAnswerComment(latest, answer, text))
            }
          />
        </Field>
        <Field label={gt`Synonyms`} className="max-sm:col-span-2">
          <DraftInput
            nativeInput
            size="sm"
            aria-label={gt`Synonyms of the ${{ place }} button, separated by commas`}
            placeholder={gt`Separate with commas`}
            value={action.synonyms.join(", ")}
            onCommit={(list) =>
              onWordsChange((latest) => withQuickAnswerSynonyms(latest, answer, list))
            }
          />
        </Field>
        <Field label={gt`Color`}>
          <ColorButton
            label={gt`Color of the ${{ place }} button`}
            kind={answer}
            color={action.color}
            onChange={(color) => change({ color })}
          />
        </Field>
        <div className="mb-1 grid">
          <Sample highlighter={highlighter} kind={answer} />
        </div>
      </div>
      {taken.length > 0 ? (
        <p role="status" className="text-xs text-warning">
          {taken
            .map(
              ({ word, owner }) =>
                gt`"${{ word }}" already belongs to ${{ place: m(PLACE_LABELS[owner]) }}.`,
            )
            .join(" ")}
        </p>
      ) : null}
    </div>
  );
}

function Field(props: {
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={cn("grid min-w-0 gap-1", props.className)}>
      <span aria-hidden="true" className="text-xs text-muted-foreground">
        {props.label}
      </span>
      {props.children}
    </div>
  );
}

function Sample(props: {
  readonly highlighter: HighlighterSettings;
  readonly kind: HighlightKind;
}) {
  return (
    <span
      className="shrink-0 rounded-sm px-1 text-center text-sm text-foreground"
      style={{ backgroundColor: highlightBackground(props.highlighter, props.kind) }}
    >
      <T context="sample of highlighted text">Sample</T>
    </span>
  );
}

function ColorButton(props: {
  readonly label: string;
  readonly kind: HighlightKind;
  readonly color: string | null;
  readonly onChange: (color: string | null) => void;
}) {
  const { color, kind, label, onChange } = props;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            aria-label={label}
            style={{ backgroundColor: color ?? THEME_HIGHLIGHT_COLORS[kind] }}
          />
        }
      />
      <PopoverPopup side="bottom" align="end" sideOffset={6} padding="none">
        <CustomColorPanel
          value={color ?? PICKER_START[kind]}
          onPreview={() => {}}
          onCommit={(next) => onChange(next.toLowerCase())}
          showAddButton={false}
        />
        {color ? (
          <div className="border-t border-border/60 p-1">
            <PopoverClose
              render={
                <Button
                  type="button"
                  size="compact"
                  variant="ghost-muted"
                  className="w-full justify-start"
                  onClick={() => onChange(null)}
                >
                  <T>Theme color</T>
                </Button>
              }
            />
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

function PercentSlider(props: {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly onChange: (value: number) => void;
}) {
  const { id, label, max, min, onChange, value } = props;
  const progress = (value - min) / (max - min);
  return (
    <div className="flex w-full items-center gap-3 sm:w-52">
      <output
        className="min-w-14 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
        htmlFor={id}
      >
        {value}%
      </output>
      <input
        id={id}
        type="range"
        className="settings-slider min-w-0 flex-1"
        aria-label={label}
        min={min}
        max={max}
        step={1}
        value={value}
        style={
          {
            "--settings-slider-progress": `${progress * 100}%`,
            "--settings-slider-fill-offset": `${0.5 - progress}rem`,
          } as CSSProperties
        }
        onChange={(event) => {
          const next = Number(event.currentTarget.value);
          if (Number.isInteger(next) && next >= min && next <= max) onChange(next);
        }}
      />
    </div>
  );
}
