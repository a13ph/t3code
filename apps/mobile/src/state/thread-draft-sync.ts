import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createThreadDraftAtoms,
  startThreadDraftSync,
  type ThreadDraftStore,
} from "@t3tools/client-runtime/state/thread-draft-sync";
import type { EnvironmentId } from "@t3tools/contracts";
import { AppState } from "react-native";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { isComposerDictating } from "./composer-busy";
import { isNewTaskDraftKey } from "./new-task-draft-key";
import { isQueuedEditDraftKey } from "./queued-edit-draft-key";
import { serverEnvironment } from "./server";
import {
  clearComposerDraftContent,
  composerDraftsAtom,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftContext,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

async function stateFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, "composer-drafts");
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, "thread-draft-sync.json");
}

const isThreadDraftKey = (key: string) =>
  !isNewTaskDraftKey(key) && !isQueuedEditDraftKey(key) && parseScopedThreadKey(key) !== null;

/** The composer drafts of existing threads; an unsent new task is known to this device only. */
export const mobileThreadDraftStore: ThreadDraftStore = {
  ready: waitForComposerDraftsLoaded,
  keys: () => Object.keys(appAtomRegistry.get(composerDraftsAtom)).filter(isThreadDraftKey),
  read: (key) => {
    if (!isThreadDraftKey(key)) return null;
    const { text, context } = getComposerDraftSnapshot(key);
    return { text, records: context?.records ?? [] };
  },
  apply: (key, { text, records }) => {
    const { attachments, context } = getComposerDraftSnapshot(key);
    // Clearing first tells the native editor that a late keystroke belongs to the old text.
    if (attachments.length === 0) clearComposerDraftContent(key);
    const attached = (context?.records ?? []).filter((record) => "attachmentId" in record);
    const next = [...attached, ...records];
    setComposerDraftContext(key, next.length === 0 ? undefined : { version: 1, records: next });
    // Drops the records the new text no longer names.
    setComposerDraftText(key, text);
    // Typing goes on after the new text, not at the old caret in the middle of it.
    const shown = getComposerDraftSnapshot(key).text;
    rememberComposerDraftSelection(key, shown, { start: shown.length, end: shown.length });
  },
  subscribe: (listener) => appAtomRegistry.subscribe(composerDraftsAtom, listener),
  busy: isComposerDictating,
};

let release: ReturnType<typeof startThreadDraftSync>["release"] | undefined;

/**
 * Runs `remove`, which takes these servers' drafts off the phone, without clearing them on the
 * other devices. When it fails, the drafts are shared again; the returned function does that
 * for when the servers stay after all.
 */
export async function withoutThreadDraftSync(
  environmentIds: ReadonlySet<EnvironmentId>,
  remove: () => Promise<void>,
): Promise<() => void> {
  const follow = (await release?.(environmentIds)) ?? (() => undefined);
  try {
    await remove();
    return follow;
  } catch (error) {
    follow();
    throw error;
  }
}

export function installThreadDraftSync(): () => void {
  const sync = startThreadDraftSync({
    registry: appAtomRegistry,
    atoms: createThreadDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    configValueAtom: serverEnvironment.configValueAtom,
    store: mobileThreadDraftStore,
    clientId: uuidv4(),
    storage: {
      load: async () => {
        const file = await stateFile();
        return file.exists ? file.text() : null;
      },
      save: async (state) => {
        await flushComposerDrafts();
        await writeFileAtomically(await stateFile(), state);
        return true;
      },
    },
  });
  release = sync.release;
  const appState = AppState.addEventListener("change", (state) => {
    if (state !== "active") sync.flush();
  });
  return () => {
    appState.remove();
    release = undefined;
    sync.dispose();
  };
}
