interface FileEditorDismissalOptions {
  root: HTMLElement;
  editor: {
    setSelections: (selections: []) => void;
  };
  isBlocked: () => boolean;
  isIgnoredTarget?: (event: PointerEvent) => boolean;
  onDismiss: () => void;
  onSelectAll: () => void;
}

export function clearFileEditorNativeSelection(root: HTMLElement | null): void {
  const selection = root?.ownerDocument.getSelection();
  if (!root || !selection || selection.rangeCount === 0) return;
  const shadowRoot = root.querySelector("diffs-container")?.shadowRoot;
  let node: Node | undefined;
  try {
    node = shadowRoot
      ? selection.getComposedRanges({ shadowRoots: [shadowRoot] })[0]?.startContainer
      : (selection.anchorNode ?? undefined);
  } catch {
    node = selection.anchorNode ?? undefined;
  }
  if (node && (root.contains(node) || shadowRoot?.contains(node))) selection.removeAllRanges();
}

function dismissFileEditorInteraction({
  root,
  editor,
  onDismiss,
}: Pick<FileEditorDismissalOptions, "root" | "editor" | "onDismiss">): void {
  onDismiss();
  editor.setSelections([]);

  const file = root.querySelector<HTMLElement>("diffs-container");
  const activeElement = file?.shadowRoot?.activeElement;
  if (activeElement instanceof HTMLElement) {
    activeElement.blur();
  }
  // Pierre moves its own caret on Shift+Arrow, so a stale native caret would swallow the next click's selectionchange.
  clearFileEditorNativeSelection(root);
}

function isFileEditorFocused(root: HTMLElement): boolean {
  const file = root.querySelector<HTMLElement>("diffs-container");
  return file?.shadowRoot?.activeElement?.hasAttribute("data-content") === true;
}

export function installFileEditorDismissal({
  root,
  editor,
  isBlocked,
  isIgnoredTarget,
  onDismiss,
  onSelectAll,
}: FileEditorDismissalOptions): () => void {
  let menuOpen = false;
  const handleContextMenu = () => {
    menuOpen = isFileEditorFocused(root);
  };
  // Chromium starts native Select All on the shadow host. The mounted rows cover
  // only the viewport, so let the editor select its document instead.
  const handleSelectStart = (event: Event) => {
    if (
      !menuOpen ||
      event.target !== root.querySelector("diffs-container") ||
      !isFileEditorFocused(root)
    )
      return;
    menuOpen = false;
    event.preventDefault();
    onSelectAll();
  };
  const handlePointerDown = (event: PointerEvent) => {
    menuOpen = false;
    if (isBlocked() || event.composedPath().includes(root) || isIgnoredTarget?.(event)) return;
    dismissFileEditorInteraction({ root, editor, onDismiss });
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    menuOpen = false;
    if (event.key !== "Escape" || isBlocked() || !isFileEditorFocused(root)) return;
    event.stopImmediatePropagation();
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    dismissFileEditorInteraction({ root, editor, onDismiss });
  };

  // The editor's own document: a thread pop-out is another one.
  const doc = root.ownerDocument;
  root.addEventListener("contextmenu", handleContextMenu, true);
  root.addEventListener("selectstart", handleSelectStart, true);
  doc.addEventListener("pointerdown", handlePointerDown, true);
  doc.addEventListener("keydown", handleKeyDown, true);
  return () => {
    root.removeEventListener("contextmenu", handleContextMenu, true);
    root.removeEventListener("selectstart", handleSelectStart, true);
    doc.removeEventListener("pointerdown", handlePointerDown, true);
    doc.removeEventListener("keydown", handleKeyDown, true);
  };
}
