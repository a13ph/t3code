import type { AssistantCitation } from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindingMatching";

import {
  resolveAssistantCitationRange,
  type AssistantCitationSourceAnchor,
} from "./assistantTextSelection";

/** ProseMirror puts its own selection back a moment after it gains focus. */
const FOCUS_SETTLE_MS = 100;

/** The text each document selected again after its citation closed, until the next press. */
const kept = new WeakMap<Document, { readonly range: Range; readonly ended: AbortController }>();

/** Whether the selection is one that was put back, so it offers no actions by itself. */
export function isKeptSelection(document: Document): boolean {
  const range = kept.get(document)?.range;
  const selection = document.getSelection();
  if (!range || !selection || selection.isCollapsed) return false;
  const current = selection.getRangeAt(0);
  return (
    current.startContainer === range.startContainer &&
    current.startOffset === range.startOffset &&
    current.endContainer === range.endContainer &&
    current.endOffset === range.endOffset
  );
}

/**
 * Selects cited text again. Focus stays in the composer, so its caret and Enter work as before:
 * the first key pressed there takes the selection back, except one that copies.
 */
export function keepSelection(
  { source, range, viewport }: AssistantCitationSourceAnchor,
  citation: AssistantCitation,
): void {
  if (!source.isConnected || !viewport.contains(source)) return;
  const document = source.ownerDocument;
  const intact =
    !range.collapsed &&
    source.contains(range.startContainer) &&
    source.contains(range.endContainer);
  const text = intact ? range : resolveAssistantCitationRange(source, citation);
  if (!text) return;
  const select = () => {
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(text.cloneRange());
  };
  kept.get(document)?.ended.abort();
  const ended = new AbortController();
  kept.set(document, { range: text.cloneRange(), ended });
  select();
  let settling = true;
  const settle = () => {
    settling = false;
  };
  const options = { signal: ended.signal, capture: true };
  document.addEventListener(
    "pointerdown",
    (event) => {
      settle();
      if (event.button !== 0) return;
      // Selected once more, even the same text is the user's own selection.
      ended.abort();
      kept.delete(document);
    },
    options,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (!copiesSelection(event)) settle();
    },
    options,
  );
  document.addEventListener(
    "selectionchange",
    () => {
      if (!settling || isKeptSelection(document)) return;
      settle();
      select();
    },
    options,
  );
  setTimeout(settle, FOCUS_SETTLE_MS);
}

const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "Control", "Fn", "Shift"]);

function copiesSelection(event: KeyboardEvent): boolean {
  // Elsewhere it opens emoji, dictation and clipboard panels, whose text comes without a key.
  if (event.key === "Meta" || event.key === "OS") return isMacPlatform(navigator.platform);
  if (MODIFIER_KEYS.has(event.key)) return true;
  if (event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) return false;
  // The physical key too: another keyboard layout types another letter there.
  return event.key.toLowerCase() === "c" || event.code === "KeyC" || event.key === "Insert";
}

/** Whether a key pressed in the focused `editor` should take the selection back from cited text. */
export function takesBackSelection(event: KeyboardEvent, editor: HTMLElement): boolean {
  const selection = editor.ownerDocument.getSelection();
  return (
    selection !== null &&
    !selection.isCollapsed &&
    !editor.contains(selection.anchorNode) &&
    !copiesSelection(event)
  );
}
