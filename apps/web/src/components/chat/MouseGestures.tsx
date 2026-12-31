import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type MouseGesture,
  type MouseGestureAction,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isQuickAnswerAction,
  mouseGestureActionLabel,
  resolveMouseGesture,
} from "@t3tools/client-runtime/mouse-gestures";
import type { QuickAnswer } from "@t3tools/shared/assistantCitations";
import { useMessages } from "gt-react";
import { MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useClientSettings } from "../../hooks/useSettings";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "../../lib/assistantTextSelection";
import { highlightColor } from "../../lib/highlighterStyle";
import { keepSelection } from "../../lib/keptSelection";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { captureQuickAnswerItem, findQuickAnswerItem } from "../../lib/quickAnswerItems";
import { cn } from "../../lib/utils";
import { usePortalContainer } from "../ui/portal-container";
import { observeAssistantCitationCommentSource } from "./AssistantCitationSource";

const MIDDLE_BUTTON = 1;
const MIDDLE_BUTTON_HELD = 4;
/** A quick click shows no pad: it opens once the button is held or the pointer moves. */
const HOLD_MS = 160;
const PAD_MOVE = 4;
const PAD_SIZE = 112;
const PAD_LABEL_HEIGHT = 32;
const SELECTION_SLOP = 4;
const LINK = "a[href]";

const DIRECTIONS = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
} as const;

const ACTION_ICONS = {
  cite: QuoteIcon,
  sideChat: MessagesSquareIcon,
  readAloud: Volume2Icon,
} as const;

type Captured = NonNullable<ReturnType<typeof captureAssistantTextSelection>>;

interface Press {
  readonly x: number;
  readonly y: number;
  /** The text as it is now: a streaming reply can replace it while the button is held. */
  readonly capture: () => Captured | null;
  readonly selected: boolean;
  /** Pressed on a link or button, whose own middle click stays. */
  readonly onControl: boolean;
  readonly messageId: MessageId;
  timer: number | null;
  stopHighlight?: () => void;
}

interface Pad {
  readonly x: number;
  readonly y: number;
  readonly aim: MouseGesture;
  readonly actions: Readonly<Record<MouseGesture, MouseGestureAction>>;
}

const closestOf = (target: EventTarget | null, selector: string) =>
  isElementOfAnyWindow(target) ? target.closest<HTMLElement>(selector) : null;

function isOnRange(range: Range, x: number, y: number): boolean {
  return [...range.getClientRects()].some(
    (rect) =>
      x >= rect.left - SELECTION_SLOP &&
      x <= rect.right + SELECTION_SLOP &&
      y >= rect.top - SELECTION_SLOP &&
      y <= rect.bottom + SELECTION_SLOP,
  );
}

/** Acts on the paragraph or selected text under a middle press, by the direction it is dragged. */
export function MouseGestures({
  viewport,
  threadRef,
  onCite,
  onAnswer,
  onAskInSideChat,
  readFromHere,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  onAnswer: (citation: AssistantCitation, answer: QuickAnswer) => boolean;
  onAskInSideChat?: ((citation: AssistantCitation) => boolean) | undefined;
  readFromHere?:
    | {
        readonly canRead: (messageId: MessageId) => boolean;
        readonly read: (messageId: MessageId, node: Node, offset: number) => void;
      }
    | undefined;
}) {
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const { actions, distance, enabled } = useClientSettings((settings) => settings.mouseGestures);
  const keepsSelection = useClientSettings((settings) => settings.keepSelectionAfterCite);
  const [pad, setPad] = useState<Pad | null>(null);
  const pressRef = useRef<Press | null>(null);
  // The rest of a press taken here: its release would paste on Linux, its click open a link.
  const swallowRef = useRef(false);

  const findText = (event: MouseEvent): Omit<Press, "x" | "y" | "timer"> | null => {
    if (!viewport) return null;
    const { clientX: x, clientY: y, target } = event;
    const capture = () => captureAssistantTextSelection(viewport, view.getSelection());
    const selection = capture();
    const onToolbar = closestOf(target, "[data-assistant-selection-toolbar]") !== null;
    const found = (captured: Captured | null) => {
      const messageId = captured?.source.dataset.assistantCitationSource;
      return messageId ? MessageId.make(messageId) : null;
    };
    if (!isElementOfAnyWindow(target)) return null;
    // Selected text can lie scrolled out of sight under the composer or another panel.
    if (!onToolbar && !viewport.contains(target)) return null;
    if (target.closest("input, textarea, select, [contenteditable=true]")) return null;
    // The quick-answer marks lie over the item they belong to.
    const onMarks = target.closest("[data-quick-answer-marks]") !== null;
    const onControl =
      !onToolbar && !onMarks && target.closest(`${LINK}, button, summary, [role=button]`) !== null;
    if (selection && (onToolbar || isOnRange(selection.range, x, y))) {
      const messageId = found(selection);
      return messageId && selection.selector.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH
        ? { capture, selected: true, onControl, messageId }
        : null;
    }
    const element = onMarks
      ? view.document
          .elementsFromPoint(x, y)
          .find((candidate) => candidate.closest("[data-assistant-citation-source]"))
      : target;
    const item = element ? findQuickAnswerItem(element, y) : null;
    const messageId = item ? found(captureQuickAnswerItem(viewport, item)) : null;
    if (!item || !messageId) return null;
    return {
      capture: () => (item.isConnected ? captureQuickAnswerItem(viewport, item) : null),
      selected: false,
      onControl,
      messageId,
    };
  };

  const citationOf = ({ source, selector, range }: Captured, selected: boolean) => ({
    citation: {
      version: 1,
      ...threadRef,
      messageId: MessageId.make(source.dataset.assistantCitationSource ?? ""),
      ...selector,
    } satisfies AssistantCitation,
    anchor: { source, range, viewport: viewport!, selected },
  });

  /** What each direction does here: an action this reply does not offer is none. */
  const actionsFor = ({ messageId, onControl }: Press): Pad["actions"] => {
    const offered = (action: MouseGestureAction): MouseGestureAction =>
      (action === "sideChat" && !onAskInSideChat) ||
      (action === "readAloud" && readFromHere?.canRead(messageId) !== true)
        ? "none"
        : action;
    return {
      click: onControl ? "none" : offered(actions.click),
      up: offered(actions.up),
      down: offered(actions.down),
      left: offered(actions.left),
      right: offered(actions.right),
    };
  };

  const end = () => {
    const press = pressRef.current;
    pressRef.current = null;
    if (press && press.timer !== null) view.clearTimeout(press.timer);
    press?.stopHighlight?.();
    setPad(null);
  };

  const openPad = (press: Press, aim: MouseGesture) => {
    if (press.timer !== null) view.clearTimeout(press.timer);
    press.timer = null;
    const captured = press.stopHighlight ? null : press.capture();
    if (captured) {
      const { citation, anchor } = citationOf(captured, press.selected);
      press.stopHighlight = observeAssistantCitationCommentSource({
        anchor,
        citation,
        onUnavailable: () => {},
      });
    }
    setPad((current) =>
      current?.aim === aim ? current : { x: press.x, y: press.y, aim, actions: actionsFor(press) },
    );
  };

  const run = (press: Press, action: MouseGestureAction) => {
    const captured = action === "none" ? null : press.capture();
    if (!captured) return;
    const { citation, anchor } = citationOf(captured, press.selected);
    if (action === "cite") {
      // Its comment box keeps the selection itself, once it closes.
      onCite(citation, anchor);
      return;
    }
    if (isQuickAnswerAction(action)) onAnswer(citation, action);
    else if (action === "sideChat") onAskInSideChat?.(citation);
    else readFromHere?.read(press.messageId, anchor.range.startContainer, anchor.range.startOffset);
    if (!press.selected) return;
    if (!keepsSelection) view.getSelection()?.removeAllRanges();
    // A focused composer takes the selection when its text changes.
    else if (isQuickAnswerAction(action)) {
      requestAnimationFrame(() => keepSelection(anchor, citation));
    }
  };

  const onMouseDown = useEffectEvent((event: MouseEvent) => {
    if (pressRef.current) {
      // Another button calls it off.
      event.preventDefault();
      swallowRef.current = true;
      end();
      return;
    }
    swallowRef.current = false;
    if (!enabled || event.button !== MIDDLE_BUTTON || event.defaultPrevented) return;
    const text = findText(event);
    if (!text) return;
    const press: Press = { ...text, x: event.clientX, y: event.clientY, timer: null };
    if (Object.values(actionsFor(press)).every((action) => action === "none")) return;
    pressRef.current = press;
    // Keeps the selection and the focus, and the browser's autoscroll from starting. A link
    // starts none, and is left alone until it is dragged.
    if (closestOf(event.target, LINK) === null || !press.onControl) event.preventDefault();
    if (press.onControl) return;
    swallowRef.current = true;
    press.timer = view.setTimeout(() => {
      if (pressRef.current === press) openPad(press, "click");
    }, HOLD_MS);
  });
  const onMouseMove = useEffectEvent((event: MouseEvent) => {
    const press = pressRef.current;
    if (!press) return;
    if (!(event.buttons & MIDDLE_BUTTON_HELD)) {
      end();
      return;
    }
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (!pad && Math.hypot(dx, dy) < PAD_MOVE) return;
    openPad(press, resolveMouseGesture(dx, dy, distance));
  });
  const onMouseUp = useEffectEvent((event: MouseEvent) => {
    if (event.button !== MIDDLE_BUTTON) return;
    const press = pressRef.current;
    if (press) {
      const gesture = resolveMouseGesture(
        event.clientX - press.x,
        event.clientY - press.y,
        distance,
      );
      end();
      if (gesture !== "click") swallowRef.current = true;
      if (swallowRef.current) run(press, actionsFor(press)[gesture]);
    }
    if (swallowRef.current) event.preventDefault();
  });
  const onAuxClick = useEffectEvent((event: MouseEvent) => {
    if (event.button !== MIDDLE_BUTTON || !swallowRef.current) return;
    swallowRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  });
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || !pressRef.current) return;
    // The app's own Escape stops the turn.
    event.preventDefault();
    event.stopPropagation();
    // Also for a press on a link, which would open it on release.
    swallowRef.current = true;
    end();
  });
  const onBlur = useEffectEvent(() => {
    if (pressRef.current) end();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the middle button over the timeline's generated Markdown, which renders no elements of ours
  useEffect(() => {
    if (!viewport) return;
    const { document } = view;
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    document.addEventListener("mousedown", onMouseDown, options);
    document.addEventListener("mousemove", onMouseMove, options);
    document.addEventListener("mouseup", onMouseUp, options);
    document.addEventListener("auxclick", onAuxClick, options);
    // On the window, before the chat's own shortcuts.
    view.addEventListener("keydown", onKeyDown, options);
    view.addEventListener("blur", onBlur, { signal: controller.signal });
    return () => {
      controller.abort();
      const press = pressRef.current;
      pressRef.current = null;
      if (press && press.timer !== null) view.clearTimeout(press.timer);
      press?.stopHighlight?.();
      setPad(null);
    };
  }, [view, viewport]);

  if (!pad) return null;
  return createPortal(<GesturePad pad={pad} view={view} />, portalContainer ?? view.document.body);
}

function GesturePad({ pad, view }: { pad: Pad; view: Window }) {
  const m = useMessages();
  const highlighter = useClientSettings((settings) => settings.highlighter);
  const scale = highlighter.size / 100;
  const size = PAD_SIZE * scale;
  const margin = size / 2 + 8;
  const clamp = (value: number, end: number) => Math.max(margin, Math.min(value, end - margin));
  const action = pad.actions[pad.aim];
  const mark = (gesture: MouseGesture) => (
    <GestureMark
      action={pad.actions[gesture]}
      color={(answer) => highlightColor(highlighter, answer)}
      sign={(answer) => highlighter.actions[answer].sign}
      aimed={pad.aim === gesture}
      size={scale}
    />
  );
  return (
    <div
      aria-hidden="true"
      data-mouse-gesture-pad={pad.aim}
      dir="ltr"
      className="pointer-events-none fixed z-50 -translate-1/2 rounded-full border border-border bg-popover text-popover-foreground shadow-lg select-none"
      style={{
        left: clamp(pad.x, view.innerWidth),
        top: clamp(pad.y, view.innerHeight - PAD_LABEL_HEIGHT),
        width: size,
        height: size,
      }}
    >
      <span className="absolute top-1/2 left-1/2 -translate-1/2">{mark("click")}</span>
      {(["up", "down", "left", "right"] as const).map((gesture) => (
        <span
          key={gesture}
          className="absolute -translate-1/2"
          style={{
            left: `${50 + DIRECTIONS[gesture].x * 34}%`,
            top: `${50 + DIRECTIONS[gesture].y * 34}%`,
          }}
        >
          {mark(gesture)}
        </span>
      ))}
      {action === "none" ? null : (
        <span className="absolute top-full left-1/2 mt-1.5 -translate-x-1/2 rounded-md border border-border bg-popover px-2 py-0.5 text-xs whitespace-nowrap shadow-md">
          {mouseGestureActionLabel(action, highlighter.actions, m)}
        </span>
      )}
    </div>
  );
}

function GestureMark({
  action,
  aimed,
  color,
  sign,
  size,
}: {
  action: MouseGestureAction;
  aimed: boolean;
  color: (answer: QuickAnswer) => string;
  sign: (answer: QuickAnswer) => string;
  size: number;
}) {
  if (action === "none") return null;
  const className = cn(
    "block leading-none font-extrabold whitespace-nowrap",
    aimed ? "scale-145" : "opacity-60",
  );
  if (isQuickAnswerAction(action)) {
    return (
      <span
        className={className}
        style={{ color: color(action), fontSize: `calc(var(--text-xl) * ${size})` }}
      >
        {sign(action)}
      </span>
    );
  }
  const Icon = ACTION_ICONS[action];
  return <Icon className={cn(className, "text-muted-foreground")} size={`${size}rem`} />;
}
