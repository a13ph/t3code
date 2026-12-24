import {
  collectCitedAssistantSpans,
  type CitedAssistantSpan,
  type QuickAnswer,
} from "@t3tools/shared/assistantCitations";
import { useState } from "react";
import { resolveAssistantCitationRange } from "~/lib/assistantTextSelection";
import type { TimelineEntry } from "../../session-logic";

export const CITED_SPAN_HIGHLIGHT_NAME = "t3-assistant-cited";
export const quickAnswerHighlightName = (answer: QuickAnswer) =>
  `${CITED_SPAN_HIGHLIGHT_NAME}-${answer}`;
// Below find matches and the citation jump flash, which register at the default priority 0.
const CITED_SPAN_HIGHLIGHT_PRIORITY = -1;
// Shorter than a control's tooltip: the comment is what the highlight is hovered for.
const COMMENTS_OPEN_DELAY_MS = 200;

type CitedSpansByMessage = ReadonlyMap<string, ReadonlyArray<CitedAssistantSpan>>;

const NO_CITED_SPANS: CitedSpansByMessage = new Map();

/**
 * Reasoning and tool deltas replace the entries; the map changes only with the citations sent and
 * those in the draft.
 */
export function useStableCitedSpans(
  entries: ReadonlyArray<TimelineEntry>,
  draftCitations = "",
): CitedSpansByMessage {
  const [state, setState] = useState<{
    readonly source: ReadonlyArray<TimelineEntry> | null;
    readonly draftCitations: string;
    readonly signature: string;
    readonly value: CitedSpansByMessage;
  }>({ source: null, draftCitations: "", signature: "", value: NO_CITED_SPANS });
  if (state.source === entries && state.draftCitations === draftCitations) return state.value;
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
    signature === state.signature
      ? state.value
      : texts.length === 0
        ? NO_CITED_SPANS
        : collectCitedAssistantSpans(texts);
  setState({ source: entries, draftCitations, signature, value });
  return value;
}

/** A cited span's comments and the line of it under the pointer. */
export interface HoveredCitedSpan {
  readonly comments: string;
  readonly line: DOMRect;
}

/**
 * Paints the spans the thread or its draft cites in one response and reports the commented one
 * hovered.
 */
export function observeCitedSpans(
  root: HTMLElement,
  spans: ReadonlyArray<CitedAssistantSpan>,
  onHover: (span: HoveredCitedSpan | null) => void,
): () => void {
  // The window that shows the response paints it: a thread pop-out has its own registry.
  const document = root.ownerDocument;
  const view = document.defaultView ?? window;
  const registry = view.CSS?.highlights;
  let painted: { range: Range; name: string; comments: string }[] = [];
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
    delete root.dataset.citedSpans;
  };
  const paint = () => {
    frame = null;
    unpaint();
    for (const span of spans) {
      const range = resolveAssistantCitationRange(root, span.citation);
      if (!range) continue;
      const name = span.answer ? quickAnswerHighlightName(span.answer) : CITED_SPAN_HIGHLIGHT_NAME;
      painted.push({ range, name, comments: span.comments.join("\n") });
      highlightFor(name)?.add(range);
    }
    if (painted.length > 0) root.dataset.citedSpans = "";
  };
  const schedulePaint = () => {
    // A streaming response mutates per token; one repaint per frame reads its text once.
    if (frame === null) frame = view.requestAnimationFrame(paint);
  };
  const onPointerMove = (event: PointerEvent) => {
    // A held button is a new selection being made; a tooltip would cover it.
    if (event.buttons !== 0) {
      hover(null);
      return;
    }
    for (const span of painted) {
      if (span.comments.length === 0) continue;
      const line = [...span.range.getClientRects()].find(
        (rect) =>
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom,
      );
      if (line) {
        hover(span, line);
        return;
      }
    }
    hover(null);
  };
  // Also on scroll: under a still pointer it would leave the last comment on unrelated text.
  const stopHover = () => hover(null);

  paint();
  // Markdown re-renders replace the text nodes the ranges point into.
  const observer = new MutationObserver(schedulePaint);
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  root.addEventListener("pointermove", onPointerMove);
  root.addEventListener("pointerdown", stopHover);
  root.addEventListener("pointerleave", stopHover);
  document.addEventListener("scroll", stopHover, { capture: true, passive: true });
  return () => {
    if (frame !== null) view.cancelAnimationFrame(frame);
    observer.disconnect();
    root.removeEventListener("pointermove", onPointerMove);
    root.removeEventListener("pointerdown", stopHover);
    root.removeEventListener("pointerleave", stopHover);
    document.removeEventListener("scroll", stopHover, { capture: true });
    unpaint();
  };
}
