import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_HIGHLIGHTER_SETTINGS, HighlighterSettings } from "./highlighter.ts";

const decode = Schema.decodeUnknownSync(HighlighterSettings);

it("fills in what saved settings leave out", () => {
  const settings = decode({ size: 150, actions: { yes: { comment: "sure" } } });
  const { actions } = DEFAULT_HIGHLIGHTER_SETTINGS;

  expect(settings).toEqual({
    ...DEFAULT_HIGHLIGHTER_SETTINGS,
    size: 150,
    actions: { ...actions, yes: { ...actions.yes, comment: "sure" } },
  });
  expect(actions.yes).toEqual({
    shown: true,
    sign: "+",
    comment: "+",
    synonyms: ["ok"],
    color: null,
  });
});

// A color ends up in a style, so it is a color and nothing else.
it.each([{ size: 300 }, { plainStrength: 0 }, { plainColor: "red; x" }])("refuses %j", (value) => {
  expect(() => decode(value)).toThrow();
});
