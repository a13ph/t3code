import { expect, it } from "vite-plus/test";

import { resolveMouseGesture } from "./mouseGestures.ts";

it.each([
  [0, 0, "click"],
  [16, 16, "click"],
  [0, -24, "up"],
  [10, 30, "down"],
  [-30, 10, "left"],
  [200, -90, "right"],
] as const)("reads a drag of %i, %i as %s", (dx, dy, gesture) => {
  expect(resolveMouseGesture(dx, dy, 24)).toBe(gesture);
});
