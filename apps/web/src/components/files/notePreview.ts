import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { resolveWorkspaceFilePath, workspaceRelativeFilePath } from "@t3tools/shared/path";

import type { MarkdownExtensions } from "../../markdown/wordsHast";
import { useRightPanelStore } from "~/rightPanelStore";

import { type NoteLinks, useNoteServer } from "./noteLinks";

const NOTE_EXTENSIONS: MarkdownExtensions = { wikilinks: true };
const noteExtensionsByBase = new WeakMap<MarkdownExtensions, MarkdownExtensions>();

// One object per base, since renderers cache by the extensions object.
export function noteExtensions(base: MarkdownExtensions | undefined): MarkdownExtensions {
  if (base === undefined) return NOTE_EXTENSIONS;
  let extensions = noteExtensionsByBase.get(base);
  if (extensions === undefined) {
    extensions = { ...base, wikilinks: true };
    noteExtensionsByBase.set(base, extensions);
  }
  return extensions;
}

/** How links in the note at `notePath` on `environmentId` resolve and open. */
export function useFileNoteLinks({
  environmentId,
  notePath,
  cwd,
  threadRef,
  onFollowLink,
}: {
  readonly environmentId: EnvironmentId;
  readonly notePath: string | null;
  readonly cwd: string;
  readonly threadRef: ScopedThreadRef;
  /** Follows a link in place, keeping history; without it a link opens in its own tab. */
  readonly onFollowLink:
    | ((path: string, line: number | undefined, environmentId: EnvironmentId) => void)
    | undefined;
}): NoteLinks {
  const server = useNoteServer(environmentId);
  return {
    environmentId,
    notePath,
    serverLabel: server.label,
    resolvesWikilinks: server.resolvesWikilinks,
    open: (resolvedPath, line, linkEnvironmentId) => {
      const target = linkEnvironmentId ?? environmentId;
      // A resolver names a note by its absolute path, the file tree by its workspace path; one
      // name for one file keeps it in one tab and its history steps honest. The workspace is on
      // the thread's server, so a file on another one goes by its absolute path.
      let path = resolvedPath;
      if (target === threadRef.environmentId) {
        const inWorkspace = workspaceRelativeFilePath(resolvedPath, cwd);
        if (inWorkspace !== null && inWorkspace !== ".") path = inWorkspace;
      } else if (cwd) {
        path = resolveWorkspaceFilePath(resolvedPath, cwd);
      }
      if (onFollowLink) onFollowLink(path, line, target);
      else useRightPanelStore.getState().openFile(threadRef, path, line, "kept", target);
    },
  };
}
