import type { ScopedThreadRef } from "@t3tools/contracts";

import type { FileSurface, RightPanelSurface, ThreadRightPanelState } from "./rightPanelStore";

/** A file a tab showed, as its surface names it. */
export interface FileHistoryEntry {
  relativePath: string;
  environmentId?: string;
}

// Files a tab showed before, oldest first; kept short, as a browser tab's is in practice.
const MAX_FILE_HISTORY = 50;

// The same path on two servers is two files, so another server's id leads with it.
export const fileSurfaceId = (relativePath: string, environmentId?: string) =>
  environmentId === undefined
    ? (`file:${relativePath}` as const)
    : (`file:${encodeURIComponent(environmentId)}:${relativePath}` as const);

/** The environment a file surface stores: none for a file on the thread's own server. */
export const otherEnvironmentId = (ref: ScopedThreadRef, environmentId: string | undefined) =>
  environmentId === ref.environmentId ? undefined : environmentId;

/** `surface` as a file of another server; undefined leaves it on the thread's. */
export const fileSurfaceOn = (
  environmentId: string | undefined,
  surface: FileSurface,
): FileSurface =>
  environmentId === undefined
    ? surface
    : { ...surface, id: fileSurfaceId(surface.relativePath, environmentId), environmentId };

/** `surface` on the server of the tab it is opened from, such as a folder of the file shown. */
export const fileSurfaceBeside = (source: RightPanelSurface, surface: FileSurface): FileSurface =>
  fileSurfaceOn(source.kind === "file" ? source.environmentId : undefined, surface);

function fileHistoryEntries(value: unknown): FileHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is FileHistoryEntry =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as FileHistoryEntry).relativePath === "string" &&
        (entry as FileHistoryEntry).relativePath !== "" &&
        ((entry as FileHistoryEntry).environmentId === undefined ||
          typeof (entry as FileHistoryEntry).environmentId === "string"),
    )
    .slice(-MAX_FILE_HISTORY)
    .map(({ relativePath, environmentId }) => ({
      relativePath,
      ...(environmentId === undefined ? {} : { environmentId }),
    }));
}

/** A stored file surface without a server or history entries that are not what they should be. */
export function withStoredFileHistory(surface: FileSurface): FileSurface {
  const { environmentId, back: storedBack, forward: storedForward, ...rest } = surface;
  const back = fileHistoryEntries(storedBack);
  const forward = fileHistoryEntries(storedForward);
  return {
    ...rest,
    ...(typeof environmentId === "string" ? { environmentId } : {}),
    ...(back.length > 0 ? { back } : {}),
    ...(forward.length > 0 ? { forward } : {}),
  };
}

const historyEntryOf = (surface: FileSurface): FileHistoryEntry => ({
  relativePath: surface.relativePath,
  ...(surface.environmentId === undefined ? {} : { environmentId: surface.environmentId }),
});

/**
 * Shows `target` in place of the file tab `surfaceId`, with the history it is given; another tab
 * already showing `target` is closed, so the one tab keeps the trail.
 */
function replaceFileSurface(
  current: ThreadRightPanelState,
  surfaceId: string,
  target: FileSurface,
): ThreadRightPanelState {
  const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
  if (index < 0) return current;
  const surfaces = current.surfaces.flatMap((surface, i) =>
    i === index ? [target] : surface.id === target.id ? [] : [surface],
  );
  return { ...current, isOpen: true, activeSurfaceId: target.id, surfaces };
}

/** Shows the linked file in the tab `surfaceId`; `openTarget` runs only when the tab can follow. */
export function followFileLink(
  current: ThreadRightPanelState,
  surfaceId: string,
  openTarget: () => FileSurface,
): ThreadRightPanelState {
  const source = current.surfaces.find((surface) => surface.id === surfaceId);
  if (source?.kind !== "file" || source.attachment !== undefined) return current;
  const target = openTarget();
  if (target.id === source.id) {
    // A link to the note itself, such as to one of its lines: reveal, keep history.
    return replaceFileSurface(current, surfaceId, {
      ...source,
      revealLine: target.revealLine,
      revealRequestId: target.revealRequestId,
    });
  }
  const back = [...(source.back ?? []), historyEntryOf(source)].slice(-MAX_FILE_HISTORY);
  return replaceFileSurface(current, surfaceId, { ...target, back });
}

/** Shows the previous (`-1`) or next (`1`) file of the tab `surfaceId`. */
export function showFileHistoryStep(
  current: ThreadRightPanelState,
  surfaceId: string,
  step: -1 | 1,
  surfaceOf: (relativePath: string) => FileSurface,
): ThreadRightPanelState {
  const source = current.surfaces.find((surface) => surface.id === surfaceId);
  if (source?.kind !== "file") return current;
  const back = source.back ?? [];
  const forward = source.forward ?? [];
  const entry = step < 0 ? back.at(-1) : forward[0];
  if (entry === undefined) return current;
  const history =
    step < 0
      ? { back: back.slice(0, -1), forward: [historyEntryOf(source), ...forward] }
      : { back: [...back, historyEntryOf(source)], forward: forward.slice(1) };
  return replaceFileSurface(current, surfaceId, {
    ...fileSurfaceOn(entry.environmentId, surfaceOf(entry.relativePath)),
    ...(history.back.length > 0 ? { back: history.back.slice(-MAX_FILE_HISTORY) } : {}),
    ...(history.forward.length > 0 ? { forward: history.forward.slice(0, MAX_FILE_HISTORY) } : {}),
  });
}
