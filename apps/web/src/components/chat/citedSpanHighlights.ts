import {
  collectCitedAssistantSpans,
  type CitedAssistantSpan,
  type QuickAnswer,
} from "@t3tools/shared/assistantCitations";
import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  type AssistantCitation,
  type QuickAnswerActions,
} from "@t3tools/contracts";
import { useState } from "react";
import { resolveAssistantCitationRange } from "~/lib/assistantTextSelection";
import { isElementOfAnyWindow } from "../../lib/ownerWindow";
import type { TimelineEntry } from "../../session-logic";

export const CITED_SPAN_HIGHLIGHT_NAME = "t3-assistant-cited";
export const quickAnswerHighlightName = (answer: QuickAnswer) =>
  `${CITED_SPAN_HIGHLIGHT_NAME}-${answer}`;
// Below find matches and the citation jump flash, which register at the default priority 0.
const CITED_SPAN_HIGHLIGHT_PRIORITY = -1;
// Shorter than a control's tooltip: the comment is what the highlight is hovered for.
const COMMENTS_OPEN_DELAY_MS = 200;
/** A press that moved further than this was a selection, even if citing it cleared it. */
const CLICK_SLOP = 4;
/** Elements that keep their own clicks. */
const INTERACTIVE_SELECTOR =
  "a, button, input, textarea, select, summary, label, video, audio, [role=button], [role=link], [contenteditable=true]";
/**
 * The press on each response. Kept past its observer: the press can also save an open comment, which
 * changes the cited spans before the click arrives.
 */
const presses = new WeakMap<HTMLElement, { x: number; y: number; clearsSelection: boolean }>();

type CitedSpansByMessage = ReadonlyMap<string, ReadonlyArray<CitedAssistantSpan>>;

const NO_CITED_SPANS: CitedSpansByMessage = new Map();

/**
 * Reasoning and tool deltas replace the entries; the map changes only with the citations sent and
 * those in the draft.
 */
export function useStableCitedSpans(
  entries: ReadonlyArray<TimelineEntry>,
  draftCitations = "",
  actions: QuickAnswerActions = DEFAULT_HIGHLIGHTER_SETTINGS.actions,
): CitedSpansByMessage {
  const [state, setState] = useState<{
    readonly source: ReadonlyArray<TimelineEntry> | null;
    readonly draftCitations: string;
    readonly actions: QuickAnswerActions;
    readonly signature: string;
    readonly value: CitedSpansByMessage;
  }>({ source: null, draftCitations: "", actions, signature: "", value: NO_CITED_SPANS });
  if (
    state.source === entries &&
    state.draftCitations === draftCitations &&
    state.actions === actions
  ) {
    return state.value;
  }
  const texts = entries.flatMap((entry) =>
    entry.kind === "message" &&
    entry.message.role === "user" &&
    entry.message.text.includes("t3-citation:")
      ? [entry.message.text]
      : [],
  );
  if (draftCitations) texts.push(draftCitations);
  const signature = texts.join("\u0000");
  const value =
    signature === state.signature && actions === state.actions
      ? state.value
      : texts.length === 0
        ? NO_CITED_SPANS
        : collectCitedAssistantSpans(texts, actions);
  setState({ source: entries, draftCitations, actions, signature, value });
  return value;
}

/** A cited span's comments and the line of it under the pointer. */
export interface HoveredCitedSpan {
  readonly comments: string;
  readonly line: DOMRect;
}

/**
 * Paints the spans the thread or its draft cites in one response, and reports the commented one
 * hovered and the one clicked.
 */
export function observeCitedSpans(
  root: HTMLElement,
  spans: ReadonlyArray<CitedAssistantSpan>,
  onHover: (span: HoveredCitedSpan | null) => void,
  onOpen?: (citation: AssistantCitation) => void,
): () => void {
  // The window that shows the response paints it: a thread pop-out has its own registry.
  const document = root.ownerDocument;
  const view = document.defaultView ?? window;
  const registry = view.CSS?.highlights;
  let painted: { citation: AssistantCitation; range: Range; name: string; comments: string }[] = [];
  let hovered: (typeof painted)[number] | null = null;
  let hoverTimer: number | null = null;
  let frame: number | null = null;

  const highlightFor = (name: string) => {
    if (!registry || !view.Highlight) return null;
    let highlight = registry.get(name);
    if (!highlight) {
      highlight = new view.Highlight();
      highlight.priority = CITED_SPAN_HIGHLIGHT_PRIORITY;
      registry.set(name, highlight);
    }
    return highlight;
  };
  const hover = (next: (typeof painted)[number] | null, line?: DOMRect) => {
    if (next === hovered) return;
    hovered = next;
    if (hoverTimer !== null) view.clearTimeout(hoverTimer);
    hoverTimer = null;
    onHover(null);
    if (!next || !line) return;
    hoverTimer = view.setTimeout(() => {
      hoverTimer = null;
      onHover({ comments: next.comments, line });
    }, COMMENTS_OPEN_DELAY_MS);
  };
  const unpaint = () => {
    hover(null);
    for (const { range, name } of painted) {
      const highlight = registry?.get(name);
      if (!highlight) continue;
      highlight.delete(range);
      if (highlight.size === 0) registry?.delete(name);
    }
    painted = [];
    root.style.cursor = "";
    delete root.dataset.citedSpans;
  };
  const paint = () => {
    frame = null;
    unpaint();
    for (const span of spans) {
      const range = resolveAssistantCitationRange(root, span.citation);
      if (!range) continue;
      const name = span.answer ? quickAnswerHighlightName(span.answer) : CITED_SPAN_HIGHLIGHT_NAME;
      const comments = span.comments.join("\n");
      painted.push({ citation: span.citation, range, name, comments });
      highlightFor(name)?.add(range);
    }
    // Words cited inside a cited item are what the pointer is on; of the same words, the latest.
    painted.reverse().sort((a, b) => a.citation.text.length - b.citation.text.length);
    if (painted.length > 0) root.dataset.citedSpans = "";
  };
  const schedulePaint = () => {
    // A streaming response mutates per token; one repaint per frame reads its text once.
    if (frame === null) frame = view.requestAnimationFrame(paint);
  };
  const lineAt = ({ range }: (typeof painted)[number], { clientX, clientY }: MouseEvent) =>
    [...range.getClientRects()].find(
      (rect) =>
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom,
    );
  const onPointerMove = (event: PointerEvent) => {
    // A held button is a new selection being made; a tooltip would cover it.
    if (event.buttons !== 0) {
      hover(null);
      return;
    }
    // The first commented hit also establishes that the pointer is over a citation.
    let hit = false;
    for (const span of painted) {
      if (!span.comments && (!onOpen || hit)) continue;
      const line = lineAt(span, event);
      if (!line) continue;
      hit = true;
      if (!span.comments) continue;
      if (onOpen) root.style.cursor = "pointer";
      hover(span, line);
      return;
    }
    if (onOpen) root.style.cursor = hit ? "pointer" : "";
    hover(null);
  };
  const onPointerDown = (event: PointerEvent) => {
    hover(null);
    const selection = document.getSelection();
    const timeline = root.closest("[data-assistant-citation-viewport]") ?? root;
    presses.set(root, {
      x: event.clientX,
      y: event.clientY,
      clearsSelection: selection?.isCollapsed === false && timeline.contains(selection.anchorNode),
    });
  };
  const onClick = (event: MouseEvent) => {
    const pressed = presses.get(root);
    presses.delete(root);
    if (
      !pressed ||
      pressed.clearsSelection ||
      Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > CLICK_SLOP ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.detail > 1 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      document.getSelection()?.isCollapsed === false ||
      !isElementOfAnyWindow(event.target) ||
      !root.contains(event.target) ||
      event.target.closest(INTERACTIVE_SELECTOR)
    ) {
      return;
    }
    const span = painted.find((candidate) => lineAt(candidate, event));
    if (span) onOpen?.(span.citation);
  };
  // Also on scroll: under a still pointer it would leave the last comment on unrelated text.
  const stopHover = () => hover(null);

  paint();
  // Markdown re-renders replace the text nodes the ranges point into.
  const observer = new MutationObserver(schedulePaint);
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  root.addEventListener("pointermove", onPointerMove);
  root.addEventListener("pointerdown", onPointerDown);
  root.addEventListener("pointerleave", stopHover);
  document.addEventListener("scroll", stopHover, { capture: true, passive: true });
  // Last in the bubble, so what else a tap does here can claim it first.
  if (onOpen) document.addEventListener("click", onClick);
  return () => {
    if (frame !== null) view.cancelAnimationFrame(frame);
    observer.disconnect();
    root.removeEventListener("pointermove", onPointerMove);
    root.removeEventListener("pointerdown", onPointerDown);
    root.removeEventListener("pointerleave", stopHover);
    document.removeEventListener("scroll", stopHover, { capture: true });
    document.removeEventListener("click", onClick);
    unpaint();
  };
}
