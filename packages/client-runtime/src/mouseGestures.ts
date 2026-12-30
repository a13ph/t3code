import type {
  MouseGesture,
  MouseGestureAction,
  QuickAnswer,
  QuickAnswerActions,
} from "@t3tools/contracts";
import { QUICK_ANSWERS } from "@t3tools/shared/assistantCitations";
import { msg, type Msg } from "gt-i18n";

import { quickAnswerLabel } from "./quickAnswers.ts";

/** The direction of a drag from where the button went down; a click until it is `distance` long. */
export function resolveMouseGesture(dx: number, dy: number, distance: number): MouseGesture {
  if (Math.hypot(dx, dy) < distance) return "click";
  if (Math.abs(dx) > Math.abs(dy)) return dx < 0 ? "left" : "right";
  return dy < 0 ? "up" : "down";
}

export const isQuickAnswerAction = (action: MouseGestureAction): action is QuickAnswer =>
  QUICK_ANSWERS.some((answer) => answer === action);

const ACTION_LABELS: Readonly<Record<Exclude<MouseGestureAction, QuickAnswer>, string | Msg>> = {
  cite: msg({ context: "what a mouse gesture does" })`Cite with a comment`,
  sideChat: msg({ context: "what a mouse gesture does" })`Ask in side chat`,
  readAloud: msg({ context: "what a mouse gesture does" })`Read from here`,
  none: msg({ context: "what a mouse gesture does" })`Nothing`,
};

/** A quick answer goes by its own words here too, as on its button. */
export function mouseGestureActionLabel(
  action: MouseGestureAction,
  answers: QuickAnswerActions,
  resolve: (message: string | Msg) => string,
): string {
  return isQuickAnswerAction(action)
    ? quickAnswerLabel(action, answers, resolve)
    : resolve(ACTION_LABELS[action]);
}
