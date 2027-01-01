import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { QUICK_ANSWERS } from "./highlighter.ts";

/** What the held middle button did before it was let go. */
export type MouseGesture = "click" | "up" | "down" | "left" | "right";

export const MOUSE_GESTURE_ACTIONS = [
  "cite",
  ...QUICK_ANSWERS,
  "sideChat",
  "readAloud",
  "none",
] as const;
export type MouseGestureAction = (typeof MOUSE_GESTURE_ACTIONS)[number];

export const MIN_MOUSE_GESTURE_DISTANCE = 10;
export const MAX_MOUSE_GESTURE_DISTANCE = 80;

const gestureAction = (action: MouseGestureAction) =>
  Schema.Literals(MOUSE_GESTURE_ACTIONS).pipe(Schema.withDecodingDefault(Effect.succeed(action)));

export const MouseGestureSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Pixels the pointer moves before a press counts as a direction. */
  distance: Schema.Int.check(
    Schema.isBetween({ minimum: MIN_MOUSE_GESTURE_DISTANCE, maximum: MAX_MOUSE_GESTURE_DISTANCE }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(24))),
  /** The defaults follow the quick-answer marks: the quote in the middle, an answer on each side. */
  actions: Schema.Struct({
    click: gestureAction("cite"),
    up: gestureAction("yes"),
    down: gestureAction("no"),
    left: gestureAction("explain"),
    right: gestureAction("later"),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
export type MouseGestureSettings = typeof MouseGestureSettings.Type;

export const DEFAULT_MOUSE_GESTURE_SETTINGS: MouseGestureSettings = Schema.decodeSync(
  MouseGestureSettings,
)({});
