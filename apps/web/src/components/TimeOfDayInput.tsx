import { type ComponentProps, useState } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { parseTimeOfDay24, timeOfDayInputKind } from "../timestampFormat";
import { Input } from "./ui/input";

type TimeOfDayInputProps = Omit<
  ComponentProps<typeof Input>,
  "value" | "onChange" | "type" | "nativeInput"
> & {
  /** `HH:MM`, or "" while the field holds no valid time. */
  readonly value: string;
  readonly onTimeChange: (value: string) => void;
  /** "commit" reports only a valid time, on blur or Enter, so half-typed text is never saved. */
  readonly report?: "live" | "commit";
};

/** A time-of-day field that shows 24 hours, without AM/PM, when the time format setting says so. */
export function TimeOfDayInput({
  value,
  onTimeChange,
  report = "live",
  onBlur,
  onKeyDown,
  ...props
}: TimeOfDayInputProps) {
  const kind = useClientSettings((settings) => timeOfDayInputKind(settings.timestampFormat));
  const [draft, setDraft] = useState<string | null>(null);
  if (kind === "native") {
    return (
      <Input
        {...props}
        nativeInput
        type="time"
        value={value}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        onChange={(event) => onTimeChange(event.target.value)}
      />
    );
  }
  const commit = () => {
    if (draft === null) return;
    const parsed = parseTimeOfDay24(draft);
    if (report === "commit" && parsed !== null && parsed !== value) onTimeChange(parsed);
    setDraft(null);
  };
  return (
    <Input
      {...props}
      nativeInput
      type="text"
      inputMode="numeric"
      autoComplete="off"
      maxLength={5}
      value={draft ?? value}
      aria-invalid={draft !== null && parseTimeOfDay24(draft) === null ? true : undefined}
      onChange={(event) => {
        setDraft(event.target.value);
        if (report === "live") onTimeChange(parseTimeOfDay24(event.target.value) ?? "");
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        onKeyDown?.(event);
      }}
      onBlur={(event) => {
        commit();
        onBlur?.(event);
      }}
    />
  );
}
