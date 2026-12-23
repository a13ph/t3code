import type { ComposerContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  createThreadDraftAtoms,
  startThreadDraftSync,
  type ThreadDraftStore,
} from "@t3tools/client-runtime/state/thread-draft-sync";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";

import {
  type ComposerThreadDraftState,
  composerDraftHasUserContent,
  createEmptyThreadDraft,
  flushComposerDraftStorage,
  THREAD_DRAFT_SYNC_STORAGE_KEY,
  threadDraftSyncStateAtLoad,
  useComposerDraftStore,
} from "./composerDraftStore";
import { environmentCatalog } from "./connection/catalog";
import { connectionAtomRuntime } from "./connection/runtime";
import {
  asKnownContextRecord,
  buildMessageContext,
  environmentContextReference,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
  threadContextReference,
} from "./lib/composerContextRecords";
import { randomUUID } from "./lib/utils";
import { rememberRemoteDraftText } from "./remoteDraftText";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { serverEnvironment } from "./state/server";

type DraftContexts = Pick<
  ComposerThreadDraftState,
  | "terminalContexts"
  | "reviewComments"
  | "previewAnnotations"
  | "threadContexts"
  | "environmentContexts"
>;

/** Splits records into the draft's own lists; `text` names them by the ids those lists give. */
function draftContextsFrom(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): { readonly prompt: string; readonly contexts: DraftContexts } {
  const contexts = {
    terminalContexts: [] as DraftContexts["terminalContexts"],
    reviewComments: [] as DraftContexts["reviewComments"],
    previewAnnotations: [] as DraftContexts["previewAnnotations"],
    threadContexts: [] as DraftContexts["threadContexts"],
    environmentContexts: [] as DraftContexts["environmentContexts"],
  };
  const references = new Map<string, ComposerContextReference>();
  const threadId = parseScopedThreadKey(key)?.threadId;
  for (const unknownRecord of records) {
    const record = asKnownContextRecord(unknownRecord);
    if (record?.kind === "terminal" && threadId !== undefined) {
      const context = terminalContextDraftFromRecord(record, threadId);
      contexts.terminalContexts.push(context);
      references.set(record.contextId, terminalContextReference(context));
    } else if (record?.kind === "review-comment") {
      const comment = reviewCommentFromRecord(record);
      contexts.reviewComments.push(comment);
      references.set(record.contextId, reviewCommentContextReference(comment));
    } else if (record?.kind === "preview-annotation") {
      const annotation = previewAnnotationFromRecord(record);
      contexts.previewAnnotations.push(annotation);
      references.set(record.contextId, previewAnnotationContextReference(annotation));
    } else if (record?.kind === "thread") {
      contexts.threadContexts.push(record);
      references.set(record.contextId, threadContextReference(record));
    } else if (record?.kind === "environment") {
      contexts.environmentContexts.push(record);
      references.set(record.contextId, environmentContextReference(record));
    }
  }
  const prompt = replaceComposerContextReferences(text, (occurrence) => {
    const reference = references.get(occurrence.contextId);
    return reference === undefined || reference.contextId === occurrence.contextId
      ? occurrence.source
      : formatComposerContextReference({
          kind: reference.kind,
          contextId: ComposerContextId.make(reference.contextId),
          label: occurrence.label,
        });
  });
  return { prompt, contexts };
}

// Between these events an input method, such as one for Japanese, holds unfinished text that
// replacing the draft would throw away.
let isComposing = false;

/**
 * New chats, and the threads they become. Until such a chat is moved to its thread, the move
 * would replace a text the sync put there.
 */
function newChatKeys(
  draftThreads: ReturnType<typeof useComposerDraftStore.getState>["draftThreadsByThreadKey"],
): ReadonlySet<string> {
  return new Set(
    Object.entries(draftThreads).flatMap(([key, { environmentId, threadId, promotedTo }]) => [
      key,
      scopedThreadKey(promotedTo ?? scopeThreadRef(environmentId, threadId)),
    ]),
  );
}

/** The composer drafts of existing threads; an unsent new chat is known to this device only. */
export const webThreadDraftStore: ThreadDraftStore = {
  ready: () => Promise.resolve(),
  keys: () => {
    const { draftsByThreadKey, draftThreadsByThreadKey } = useComposerDraftStore.getState();
    const newChats = newChatKeys(draftThreadsByThreadKey);
    return Object.keys(draftsByThreadKey).filter(
      (key) => !newChats.has(key) && parseScopedThreadKey(key) !== null,
    );
  },
  read: (key) => {
    const { draftsByThreadKey, draftThreadsByThreadKey } = useComposerDraftStore.getState();
    if (newChatKeys(draftThreadsByThreadKey).has(key)) return null;
    const draft = draftsByThreadKey[key];
    if (draft === undefined) return { text: "", records: [] };
    return { text: draft.prompt, records: buildMessageContext(draft)?.records ?? [] };
  },
  apply: (key, { text, records }) => {
    const ref = parseScopedThreadKey(key);
    if (ref === null) return;
    const store = useComposerDraftStore.getState();
    const current = store.draftsByThreadKey[key] ?? createEmptyThreadDraft();
    const { prompt, contexts } = draftContextsFrom(key, text, records);
    const next: ComposerThreadDraftState = { ...current, ...contexts, prompt };
    if (!composerDraftHasUserContent(next)) {
      store.clearComposerContent(ref, { keepsPendingKeys: true });
      return;
    }
    rememberRemoteDraftText(prompt);
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: { ...state.draftsByThreadKey, [key]: next },
    }));
  },
  subscribe: (listener) =>
    useComposerDraftStore.subscribe((state, previous) => {
      if (
        state.draftsByThreadKey !== previous.draftsByThreadKey ||
        state.draftThreadsByThreadKey !== previous.draftThreadsByThreadKey
      ) {
        listener();
      }
    }),
  busy: () => isComposing,
};

export function startWebThreadDraftSync(): void {
  const sync = startThreadDraftSync({
    registry: appAtomRegistry,
    atoms: createThreadDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    configValueAtom: serverEnvironment.configValueAtom,
    store: webThreadDraftStore,
    clientId: randomUUID(),
    storage: {
      load: async () => threadDraftSyncStateAtLoad,
      save: (state) => {
        if (!flushComposerDraftStorage()) return false;
        localStorage.setItem(THREAD_DRAFT_SYNC_STORAGE_KEY, state);
        return true;
      },
    },
  });
  document.addEventListener("compositionstart", () => (isComposing = true), true);
  // An editor that is closed or left in between sends no compositionend.
  for (const end of ["compositionend", "focusout"]) {
    document.addEventListener(end, () => (isComposing = false), true);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") sync.flush();
  });
}
