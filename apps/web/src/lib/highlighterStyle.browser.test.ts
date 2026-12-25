import "~/index.css";

import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  QUICK_ANSWERS,
  type HighlighterSettings,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { highlighterStyle } from "./highlighterStyle";

/** The colours cited text gets, by highlight, under `highlighter` or with no settings at all. */
function paintedColors(highlighter: HighlighterSettings | null) {
  const viewport = document.createElement("div");
  viewport.innerHTML = "<div data-cited-spans><p>Red or green.</p></div>";
  for (const [name, value] of Object.entries(highlighter ? highlighterStyle(highlighter) : {})) {
    viewport.style.setProperty(name, String(value));
  }
  document.body.append(viewport);
  try {
    const text = viewport.querySelector("p")!;
    return ["", ...QUICK_ANSWERS.map((answer) => `-${answer}`)].map(
      (kind) => getComputedStyle(text, `::highlight(t3-assistant-cited${kind})`).backgroundColor,
    );
  } finally {
    viewport.remove();
  }
}

function computedColor(color: string) {
  const probe = document.createElement("div");
  probe.style.backgroundColor = color;
  document.body.append(probe);
  try {
    return getComputedStyle(probe).backgroundColor;
  } finally {
    probe.remove();
  }
}

it("paints cited text with the chosen colours and strengths", () => {
  const { actions } = DEFAULT_HIGHLIGHTER_SETTINGS;
  const defaults = paintedColors(DEFAULT_HIGHLIGHTER_SETTINGS);
  // The stylesheet's own colours, for text outside a timeline.
  expect(paintedColors(null)).toEqual(defaults);

  const painted = paintedColors({
    ...DEFAULT_HIGHLIGHTER_SETTINGS,
    actions: { ...actions, no: { ...actions.no, color: "#0000ff" } },
    plainColor: "#ff0000",
    plainStrength: 60,
  });

  expect(painted).toEqual([
    computedColor("color-mix(in oklab, #ff0000 60%, transparent)"),
    defaults[1],
    computedColor("color-mix(in oklab, #0000ff 24%, transparent)"),
    defaults[3],
    defaults[4],
  ]);
});
