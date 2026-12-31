import { MessageId, type AssistantCitation, type ScopedThreadRef } from "@t3tools/contracts";
import { quickAnswerLabel } from "@t3tools/client-runtime/quick-answers";
import { QUICK_ANSWERS, type QuickAnswer } from "@t3tools/shared/assistantCitations";
import { useGT, useMessages } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useClientSettings } from "../../hooks/useSettings";
import type { AssistantCitationSourceAnchor } from "../../lib/assistantTextSelection";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import {
  captureQuickAnswerItem,
  findQuickAnswerItem,
  measureQuickAnswerMarker,
  type QuickAnswerMarker,
} from "../../lib/quickAnswerItems";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const OPEN_DELAY_MS = 120;
// Longer, since a pointer crosses text on its way elsewhere.
const BLOCK_OPEN_DELAY_MS = 300;
const CLOSE_DELAY_MS = 160;
const TOUCH_SIZE = 112;
const TOUCH_SLOP = 12;
/** From a block's marker to the left end of its marks, which are `size` times as large. */
const blockReach = (size: number) => 7 + 6 * size;
/** The start of a block that opens its marks where there is no room beside it. */
const BLOCK_START = 24;

const MARK_COLORS: Record<QuickAnswer, string> = {
  yes: "text-success",
  no: "text-destructive",
  explain: "text-warning",
  later: "text-info",
};

/** The scroller the marks lie in, and where its content starts on the screen. */
interface MarksHost {
  readonly element: HTMLElement;
  readonly left: number;
  readonly top: number;
  /** The part of it on the screen, clear of the composer. */
  readonly visible: DOMRect;
}

interface OpenMarks {
  readonly item: HTMLElement;
  readonly marker: QuickAnswerMarker;
  readonly host: MarksHost;
  /** Opened by a finger, which needs a larger target than a pointer. */
  readonly touch: boolean;
  /** The marks lie over the start of a block that has no room beside it. */
  readonly over: boolean;
  /** Hidden by a swipe that can have started on them: the touch ends with its first element. */
  readonly swiped?: boolean;
}

/** Keeps a block's marks in the timeline: beside it if they fit, else over its start. */
function placeMarker(marker: QuickAnswerMarker, viewport: HTMLElement, size: number) {
  if (!marker.block || marker.row) return { marker, over: false };
  const edge = viewport.getBoundingClientRect();
  const right = Math.max(0, edge.left + blockReach(size) + 2 - marker.left);
  // A tall block can start above the timeline.
  const down = Math.max(0, edge.top + 6 + 10 * size - marker.top);
  return {
    marker: {
      ...marker,
      left: marker.left + right,
      right: marker.right + right,
      top: marker.top + down,
      bottom: marker.bottom + down,
      textLeft: marker.textLeft + right,
    },
    over: right > 0,
  };
}

/** The marks in a row, left to right as they stand around a number, the quote in the middle. */
function layoutRow({ left, right, top, bottom }: QuickAnswerMarker) {
  const cell = (right - left) / 5;
  const height = bottom - top;
  const y = (top + bottom) / 2;
  const at = (index: number) => ({
    x: left + cell * (index + 0.5),
    y,
    area: `${cell * index}px 0, ${cell * (index + 1)}px 0, ${cell * (index + 1)}px ${height}px, ${cell * index}px ${height}px`,
  });
  return {
    box: { left, top, width: right - left, height },
    marks: { explain: at(0), yes: at(1), no: at(3), later: at(4) },
    cite: { left: left + cell * 2, top, width: cell, height },
  };
}

/** The marks around the number or bullet, or beside the block, each sharing the area nearest to it. */
function layoutMarks({ marker, touch, host: { visible } }: OpenMarks, size: number) {
  const touchSize = TOUCH_SIZE * size;
  if (marker.row && !touch) return layoutRow(marker);
  let x = (marker.left + marker.right) / 2;
  let y = (marker.top + marker.bottom) / 2;
  if (touch) {
    const margin = touchSize / 2 + 4;
    x = Math.max(visible.left + margin, Math.min(x, visible.right - margin));
    y = Math.max(visible.top + margin, Math.min(y, visible.bottom - margin));
  }
  // Clear of the digits, which are taller in a heading.
  const rise = touch
    ? touchSize * 0.35
    : Math.max(10, (marker.bottom - marker.top) / 2 - 1) + 5 * (size - 1);
  const reach = touch ? touchSize / 2 : rise + 8 + 5 * size;
  const left = touch ? x - reach : marker.left - (marker.block ? blockReach(size) : 10 + 6 * size);
  const right = touch
    ? x + reach
    : marker.block
      ? marker.textLeft
      : Math.max(marker.textLeft, marker.right + 4) + 6;
  const top = y - reach;
  const width = right - left;
  const height = reach * 2;
  const center = `${x - left}px ${y - top}px`;
  const marks: Record<QuickAnswer, { x: number; y: number; area: string }> = {
    yes: { x, y: y - rise, area: `${center}, 0 0, ${width}px 0` },
    no: { x, y: y + rise, area: `${center}, 0 ${height}px, ${width}px ${height}px` },
    explain: {
      x: touch ? x - rise : marker.left - 3 - 3 * size,
      y,
      area: `${center}, 0 0, 0 ${height}px`,
    },
    later: {
      x: touch ? x + rise : (marker.right + marker.textLeft) / 2,
      y,
      area: `${center}, ${width}px 0, ${width}px ${height}px`,
    },
  };
  const cite = touch
    ? { left: x - 22 * size, top: y - 22 * size, width: 44 * size, height: 44 * size }
    : {
        left: marker.left,
        top: y - rise + 5 * size - 1,
        width: marker.right - marker.left,
        height: rise * 2 - 10 * size + 2,
      };
  return { box: { left, top, width, height }, marks, cite };
}

const isInMarks = (target: EventTarget | null) =>
  isElementOfAnyWindow(target) && target.closest("[data-quick-answer-marks]") !== null;

const markOf = (target: EventTarget | null) =>
  isElementOfAnyWindow(target)
    ? target.closest<HTMLElement>("[data-quick-answer]")?.dataset.quickAnswer
    : undefined;

/** Inside the scroller the marks move with the text, and a wheel over them scrolls it. */
function findMarksHost(
  item: HTMLElement,
  viewport: HTMLElement,
  view: Window,
  insetEnd: number,
): MarksHost {
  // From the reply up: a table in it can scroll by itself.
  let element = item.closest<HTMLElement>("[data-assistant-citation-source]");
  while (
    element &&
    element !== viewport &&
    !/auto|scroll/.test(view.getComputedStyle(element).overflowY)
  ) {
    element = element.parentElement;
  }
  const host = element ?? viewport;
  const rect = host.getBoundingClientRect();
  return {
    element: host,
    left: rect.left + host.clientLeft - host.scrollLeft,
    top: rect.top + host.clientTop - host.scrollTop,
    visible: new DOMRect(rect.left, rect.top, rect.width, rect.height - insetEnd),
  };
}

/**
 * One control for a whole timeline: replies carry no markup or listeners of their own, and the
 * citation is captured from the item's text the way a hand-made selection of it is.
 */
export function QuickAnswerMarks({
  viewport,
  insetEnd = 0,
  threadRef,
  onCite,
  onAnswer,
}: {
  viewport: HTMLElement | null;
  /** How much of the timeline's end the composer covers. */
  insetEnd?: number;
  threadRef: ScopedThreadRef;
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  onAnswer: (citation: AssistantCitation, answer: QuickAnswer) => boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const view = useOwnerWindow();
  const { actions, size: percent } = useClientSettings((settings) => settings.highlighter);
  const size = percent / 100;
  const [open, setOpen] = useState<OpenMarks | null>(null);
  // The mark under a held button: the browser gives :hover to none but the one pressed.
  const [aim, setAim] = useState<string | undefined>(undefined);
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<HTMLElement | null>(null);
  // Closed by a pick under the pointer, so it stays closed until the pointer has left it.
  const pickedRef = useRef<HTMLElement | null>(null);
  // The item whose circle this press closed, so the tap it belongs to does not open it again.
  const tappedAwayRef = useRef<HTMLElement | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) view.clearTimeout(timerRef.current);
    timerRef.current = null;
    pendingRef.current = null;
  };
  const close = () => {
    clearTimer();
    setAim(undefined);
    setOpen(null);
  };
  const closeSoon = () => {
    clearTimer();
    timerRef.current = view.setTimeout(close, CLOSE_DELAY_MS);
  };
  const markerAt = (event: PointerEvent, slop: number) => {
    if (!isElementOfAnyWindow(event.target)) return null;
    const item = findQuickAnswerItem(event.target, event.clientY);
    if (!item) return null;
    const marker = measureQuickAnswerMarker(item, size);
    if (marker?.block && viewport) {
      if (marker.row) {
        // Scrolled under the timeline's edge, the row has no place clear of text.
        const fits = slop > 0 || marker.top >= viewport.getBoundingClientRect().top;
        return fits ? { item, marker } : null;
      }
      const { over } = placeMarker(marker, viewport, size);
      const atStart =
        event.clientX <= marker.textLeft + BLOCK_START && event.clientY <= marker.bottom + slop;
      return atStart || (slop === 0 && !over) ? { item, marker } : null;
    }
    return marker &&
      event.clientX >= marker.left - slop &&
      event.clientX <= Math.max(marker.right, marker.textLeft - 1) + slop &&
      event.clientY >= marker.top - slop &&
      event.clientY <= marker.bottom + slop
      ? { item, marker }
      : null;
  };
  const onPointerMove = useEffectEvent((event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    // Pressed on a mark, since a press anywhere else closes them: open until the release.
    if (open && event.buttons & 1) {
      clearTimer();
      return;
    }
    if (event.type !== "pointerleave" && isInMarks(event.target)) {
      clearTimer();
      return;
    }
    // A held button is a selection being made.
    const found = event.buttons === 0 ? markerAt(event, 0) : null;
    if (found && found.item === pickedRef.current) return;
    pickedRef.current = null;
    const block = open && !open.touch && !open.over ? open.marker.block : undefined;
    if (
      !found &&
      block &&
      event.type !== "pointerleave" &&
      event.buttons === 0 &&
      event.clientX >= block.left - 40 * size &&
      event.clientX <= block.right &&
      event.clientY >= block.top - 12 &&
      event.clientY <= block.bottom
    ) {
      // On the way to the marks, down the margin beside the block.
      clearTimer();
      return;
    }
    if (!found) {
      if (pendingRef.current) clearTimer();
      if (open && !open.touch && timerRef.current === null) closeSoon();
      return;
    }
    if (open?.item === found.item) {
      clearTimer();
      return;
    }
    if (pendingRef.current === found.item) return;
    clearTimer();
    pendingRef.current = found.item;
    timerRef.current = view.setTimeout(
      () => {
        clearTimer();
        if (!found.item.isConnected || !viewport) return;
        // Measured again: a streaming reply can move the item during the delay.
        const marker = measureQuickAnswerMarker(found.item, size);
        if (marker && captureQuickAnswerItem(viewport, found.item)) {
          setOpen({
            item: found.item,
            ...placeMarker(marker, viewport, size),
            host: findMarksHost(found.item, viewport, view, insetEnd),
            touch: false,
          });
        }
      },
      found.marker.block ? BLOCK_OPEN_DELAY_MS : OPEN_DELAY_MS,
    );
  });
  const onTap = useEffectEvent((event: MouseEvent) => {
    if (!("pointerType" in event) || event.pointerType !== "touch" || !viewport) return;
    if (
      isElementOfAnyWindow(event.target) &&
      event.target.closest("a, button, input, label, summary, [role=button]")
    ) {
      return;
    }
    // The tap is spent, so a cited passage under it does not open as well.
    if (tappedAwayRef.current) event.preventDefault();
    const found = markerAt(event as PointerEvent, TOUCH_SLOP);
    if (!found || found.item === tappedAwayRef.current) return;
    if (captureQuickAnswerItem(viewport, found.item)) {
      event.preventDefault();
      const { item, marker } = found;
      setOpen({
        item,
        // A header cell takes a tap anywhere, so its circle opens under the finger.
        marker: marker.row ? { ...marker, left: event.clientX, right: event.clientX } : marker,
        host: findMarksHost(found.item, viewport, view, insetEnd),
        touch: true,
        over: false,
      });
    }
  });
  const onDismiss = useEffectEvent((event: Event) => {
    if (event.type === "keydown" && (event as KeyboardEvent).key !== "Escape") return;
    if (event.type === "pointerdown") {
      const away = !isInMarks(event.target);
      tappedAwayRef.current = away && open?.touch && !open.swiped ? open.item : null;
      if (!away) return;
    }
    clearTimer();
    if (!open) return;
    // Gone in the frame that shows the scroll, however busy the timeline is.
    if (event.type !== "scroll") close();
    else if (open.touch) flushSync(() => setOpen({ ...open, swiped: true }));
    else flushSync(close);
  });
  const onRelease = useEffectEvent((event: PointerEvent) => {
    setAim(undefined);
    if (open && !open.touch && !isInMarks(event.target)) closeSoon();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the pointer over the timeline's generated Markdown, which renders no elements of ours
  useEffect(() => {
    if (!viewport) return;
    const controller = new AbortController();
    const { signal } = controller;
    viewport.addEventListener("pointermove", onPointerMove, { signal });
    view.addEventListener("pointerdown", onDismiss, { signal, capture: true });
    view.addEventListener("pointerup", onRelease, { signal });
    viewport.addEventListener("pointerleave", onPointerMove, { signal });
    viewport.addEventListener("click", onTap, { signal });
    viewport.addEventListener("scroll", onDismiss, { signal, capture: true, passive: true });
    view.addEventListener("resize", onDismiss, { signal });
    // A press can lose its release to another window.
    view.addEventListener("blur", onDismiss, { signal });
    view.addEventListener("keydown", onDismiss, { signal, capture: true });
    return () => {
      controller.abort();
      if (timerRef.current !== null) view.clearTimeout(timerRef.current);
      timerRef.current = null;
      pendingRef.current = null;
    };
  }, [view, viewport]);

  if (!open || !viewport) return null;

  const act = (
    send: (citation: AssistantCitation, anchor: AssistantCitationSourceAnchor) => void,
  ) => {
    const captured = open.item.isConnected ? captureQuickAnswerItem(viewport, open.item) : null;
    const messageId = captured?.source.dataset.assistantCitationSource;
    close();
    pickedRef.current = open.item;
    if (!captured || !messageId) return;
    send(
      { version: 1, ...threadRef, messageId: MessageId.make(messageId), ...captured.selector },
      { source: captured.source, range: captured.range, viewport },
    );
  };
  const { box, marks, cite } = layoutMarks(open, size);
  const pick = (mark: string | undefined) => {
    const answer = QUICK_ANSWERS.find((known) => known === mark);
    if (answer) act((citation) => onAnswer(citation, answer));
    else if (mark === "cite") act(onCite);
  };
  const citeLabel = gt({ context: "verb, button that quotes the selected text" })`Cite`;

  return createPortal(
    <div
      ref={(node) => {
        if (!node) return;
        // A row's leftmost sign starts where the header's text does, however wide the sign is.
        const [first] =
          open.marker.row && !open.touch
            ? [...node.querySelectorAll<HTMLElement>("[data-quick-answer] > span")].sort(
                (a, b) => a.offsetLeft - b.offsetLeft,
              )
            : [];
        node.style.translate = first ? `${first.offsetWidth / 2 - first.offsetLeft}px` : "";
      }}
      data-quick-answer-marks=""
      dir="ltr"
      className={cn(
        "absolute z-40 select-none",
        open.touch && "rounded-full border border-border bg-popover shadow-lg",
        open.over && "rounded-md bg-popover",
        open.swiped && "invisible",
      )}
      style={{ ...box, left: box.left - open.host.left, top: box.top - open.host.top }}
      // The middle button starts a gesture on the item under the marks.
      onPointerDown={(event) => {
        if (event.button !== 1) event.preventDefault();
      }}
      onPointerMove={(event) => {
        if (event.buttons !== 0) setAim(markOf(event.target));
      }}
      onPointerLeave={() => setAim(undefined)}
      onTouchEnd={() => {
        if (open.swiped) close();
      }}
      onTouchCancel={close}
      // Pressed on one mark and released on another, the click lands here, on what holds both.
      onClick={(event) =>
        pick(
          markOf(event.target) ??
            markOf(view.document.elementFromPoint(event.clientX, event.clientY)),
        )
      }
    >
      {QUICK_ANSWERS.filter((answer) => actions[answer].shown).map((answer) => (
        <SharedTooltipTrigger
          key={answer}
          label={quickAnswerLabel(answer, actions, m)}
          className="pointer-events-none"
          render={
            <button
              type="button"
              aria-label={quickAnswerLabel(answer, actions, m)}
              data-quick-answer={answer}
              data-aimed={aim === answer || undefined}
              className={cn(
                "group absolute inset-0 cursor-pointer font-extrabold outline-none",
                MARK_COLORS[answer],
              )}
              style={{
                clipPath: `polygon(${marks[answer].area})`,
                fontSize: `calc(var(${open.touch ? "--text-xl" : "--text-2xs"}) * ${size})`,
                ...(actions[answer].color ? { color: actions[answer].color } : {}),
              }}
            />
          }
        >
          <span
            aria-hidden="true"
            className="absolute -translate-1/2 leading-none whitespace-nowrap transition-transform group-hover:scale-145 group-focus-visible:scale-145 group-data-aimed:scale-145"
            style={{ left: marks[answer].x - box.left, top: marks[answer].y - box.top }}
          >
            {actions[answer].sign}
          </span>
        </SharedTooltipTrigger>
      ))}
      <SharedTooltipTrigger
        label={citeLabel}
        className="pointer-events-none"
        // Above the whole control, clear of the upper mark.
        sideOffset={cite.top - box.top + 4}
        render={
          <button
            type="button"
            aria-label={citeLabel}
            data-quick-answer="cite"
            className="absolute grid cursor-pointer place-items-center text-muted-foreground outline-none"
            style={{ ...cite, left: cite.left - box.left, top: cite.top - box.top }}
          />
        }
      >
        {open.touch || open.marker.block ? (
          <QuoteIcon aria-hidden="true" size={`${(open.touch ? 1 : 0.5) * size}rem`} />
        ) : null}
      </SharedTooltipTrigger>
    </div>,
    open.host.element,
  );
}
