import type { ScopedThreadRef } from "@t3tools/contracts";

import { panelFileName } from "../../remoteFileLinks";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { threadPanelRoot } from "./ChatMarkdownMedia";

/** Opens an absolute path of a server in the thread's files panel, in the tab the file has. */
export function openThreadPanelFile(
  threadRef: ScopedThreadRef,
  path: string,
  line: number | undefined,
  environmentId: string,
): void {
  const host = rightPanelHostRef(threadRef);
  const name = panelFileName(
    { environmentId: host.environmentId, root: threadPanelRoot(host) },
    { environmentId, path },
  );
  useRightPanelStore.getState().openFile(threadRef, name, line, "kept", environmentId);
}
