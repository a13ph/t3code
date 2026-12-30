import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_MOUSE_GESTURE_SETTINGS, MouseGestureSettings } from "./mouseGestures.ts";

const decode = Schema.decodeUnknownSync(MouseGestureSettings);

it("fills in what saved settings leave out", () => {
  expect(decode({ actions: { left: "none" } })).toEqual({
    enabled: true,
    distance: 24,
    actions: { click: "cite", up: "yes", down: "no", left: "none", right: "later" },
  });
  expect(decode({})).toEqual(DEFAULT_MOUSE_GESTURE_SETTINGS);
});

it.each([{ distance: 0 }, { actions: { up: "reboot" } }])("refuses %j", (value) => {
  expect(() => decode(value)).toThrow();
});
