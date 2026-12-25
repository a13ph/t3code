import type { HighlighterSettings, QuickAnswer } from "@t3tools/contracts";
import type { CSSProperties } from "react";

export type HighlightKind = QuickAnswer | "plain";

export const THEME_HIGHLIGHT_COLORS: Readonly<Record<HighlightKind, string>> = {
  plain: "var(--muted-foreground)",
  yes: "var(--success)",
  no: "var(--destructive)",
  explain: "var(--warning)",
  later: "var(--info)",
};

export function highlightColor(highlighter: HighlighterSettings, kind: HighlightKind): string {
  const color = kind === "plain" ? highlighter.plainColor : highlighter.actions[kind].color;
  return color ?? THEME_HIGHLIGHT_COLORS[kind];
}

export function highlightBackground(highlighter: HighlighterSettings, kind: HighlightKind): string {
  const strength = kind === "plain" ? highlighter.plainStrength : highlighter.answerStrength;
  return `color-mix(in oklab, ${highlightColor(highlighter, kind)} ${strength}%, transparent)`;
}

/** Read by the `::highlight(t3-assistant-cited*)` rules in index.css. */
export function highlighterStyle(highlighter: HighlighterSettings): CSSProperties {
  return {
    "--highlighter-plain": highlightBackground(highlighter, "plain"),
    "--highlighter-yes": highlightBackground(highlighter, "yes"),
    "--highlighter-no": highlightBackground(highlighter, "no"),
    "--highlighter-explain": highlightBackground(highlighter, "explain"),
    "--highlighter-later": highlightBackground(highlighter, "later"),
  } as CSSProperties;
}
