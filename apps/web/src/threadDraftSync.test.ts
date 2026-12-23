// oxlint-disable t3code/no-mock-soup-in-tests -- The store under test is real; the server connection its module imports is not needed.
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { Atom, AtomRegistry } from "effect/reactivity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("./state/server", () => ({ serverEnvironment: {} }));

import {
  clearPendingKeysWhere,
  hasPendingKeys,
  usePendingKeys,
} from "./components/chat/pendingKeys";
import { DraftId, subscribeMovedComposerDrafts, useComposerDraftStore } from "./composerDraftStore";
import { isRemoteDraftText } from "./remoteDraftText";
import { webThreadDraftStore } from "./threadDraftSync";

const ref = scopeThreadRef(EnvironmentId.make("server"), ThreadId.make("thread"));
const KEY = scopedThreadKey(ref);

const terminal: ComposerContextRecord = {
  version: 1,
  kind: "terminal",
  contextId: ComposerContextId.make("from_the_phone"),
  label: "Terminal 1 lines 1-2",
  terminalId: "term-1",
  terminalLabel: "Terminal 1",
  lineStart: 1,
  lineEnd: 2,
  text: "npm test\nfailed",
};
const chip = (record: { kind: "terminal" | "image"; contextId: string; label: string }) =>
  formatComposerContextReference({
    ...record,
    contextId: ComposerContextId.make(record.contextId),
  });

describe("web thread drafts", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  });

  it("shows another device's text and tells about edits made here", () => {
    const listener = vi.fn();
    const unsubscribe = webThreadDraftStore.subscribe(listener);
    webThreadDraftStore.apply(KEY, { text: "from the phone", records: [] });
    expect(webThreadDraftStore.read(KEY)).toEqual({ text: "from the phone", records: [] });
    expect(webThreadDraftStore.keys()).toEqual([KEY]);
    useComposerDraftStore.getState().setPrompt(ref, "from the phone, continued");
    expect(webThreadDraftStore.read(KEY)?.text).toBe("from the phone, continued");
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("empties the composer when the draft was sent elsewhere", () => {
    useComposerDraftStore.getState().setPrompt(ref, "sent on the phone");
    webThreadDraftStore.apply(KEY, { text: "", records: [] });
    expect(webThreadDraftStore.read(KEY)).toEqual({ text: "", records: [] });
  });

  it("keeps a pasted key, which only this device has, when the text was sent elsewhere", () => {
    let update!: ReturnType<typeof usePendingKeys>[1];
    renderToStaticMarkup(
      createElement(() => {
        update = usePendingKeys(KEY, KEY)[1];
        return null;
      }),
    );
    update(() => [{ id: 1, name: "NAME", value: "value", text: "value" }]);
    useComposerDraftStore.getState().setPrompt(ref, "use this key");
    webThreadDraftStore.apply(KEY, { text: "", records: [] });
    expect(webThreadDraftStore.read(KEY)?.text).toBe("");
    expect(hasPendingKeys(KEY)).toBe(true);
    clearPendingKeysWhere(() => true);
  });

  it("shows a terminal excerpt attached on another device as a chip", () => {
    webThreadDraftStore.apply(KEY, { text: `why? ${chip(terminal)}`, records: [terminal] });
    const read = webThreadDraftStore.read(KEY);
    expect(read?.records).toHaveLength(1);
    expect(read?.records[0]).toMatchObject({ kind: "terminal", text: "npm test\nfailed" });
    expect(read?.text).toContain(read!.records[0]!.contextId);

    // Applied again as it reads back, the draft must not change, or two devices would never settle.
    webThreadDraftStore.apply(KEY, read!);
    expect(webThreadDraftStore.read(KEY)).toEqual(read);
  });

  it("tells the composer which text came from another device", () => {
    webThreadDraftStore.apply(KEY, { text: "written at the phone", records: [] });
    expect(isRemoteDraftText("written at the phone")).toBe(true);
    expect(isRemoteDraftText("written at the phone, and here")).toBe(false);
  });

  it("tells when the browser's storage was too full to save the drafts", async () => {
    let isFull = true;
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => saved.get(name) ?? null,
      setItem: (name: string, value: string) => {
        if (isFull) throw new Error("QuotaExceededError");
        saved.set(name, value);
      },
      removeItem: (name: string) => saved.delete(name),
    });
    vi.resetModules();
    try {
      const store = await import("./composerDraftStore");
      store.useComposerDraftStore.getState().setPrompt(ref, "does not fit");
      expect(store.flushComposerDraftStorage()).toBe(false);
      isFull = false;
      store.useComposerDraftStore.getState().setPrompt(ref, "fits");
      expect(store.flushComposerDraftStorage()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("drops the copy left behind when another device moved the draft", () => {
    const target = scopeThreadRef(EnvironmentId.make("other"), ThreadId.make("thread"));
    const store = useComposerDraftStore.getState();
    store.setPrompt(ref, "moved");
    store.setPrompt(target, "moved");
    const registry = AtomRegistry.make();
    const stop = subscribeMovedComposerDrafts({
      registry,
      threadRefsAtom: Atom.make([ref]),
      threadShellAtom: () =>
        Atom.make({
          handoff: { state: "departed", ...target },
        }) as never,
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
    });
    expect(webThreadDraftStore.read(KEY)?.text).toBe("");
    expect(webThreadDraftStore.read(scopedThreadKey(target))?.text).toBe("moved");
    stop();
    registry.dispose();
  });

  it("leaves a thread alone until the new chat that becomes it has moved there", () => {
    const chat = DraftId.make("new-chat");
    const store = useComposerDraftStore.getState();
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: { [chat]: { ...ref, promotedTo: ref } as never },
    });
    store.setPrompt(chat, "typed after the send");
    expect(webThreadDraftStore.read(KEY)).toBeNull();
    const listener = vi.fn();
    const unsubscribe = webThreadDraftStore.subscribe(listener);
    store.finalizePromotedDraftThread(chat);
    expect(listener).toHaveBeenCalled();
    expect(webThreadDraftStore.read(KEY)?.text).toBe("typed after the send");
    expect(webThreadDraftStore.keys()).toEqual([KEY]);
    unsubscribe();
  });

  it("drops a first message that another tab has sent, but not what was typed here", async () => {
    for (const typedHere of ["", "typed here"]) {
      const saved = new Map<string, string>();
      vi.stubGlobal("localStorage", {
        getItem: (name: string) => saved.get(name) ?? null,
        setItem: (name: string, value: string) => saved.set(name, value),
        removeItem: (name: string) => saved.delete(name),
      });
      vi.resetModules();
      try {
        const tab = await import("./composerDraftStore");
        const chat = tab.DraftId.make("new-chat");
        tab.useComposerDraftStore.setState({
          draftThreadsByThreadKey: { [chat]: { ...ref, promotedTo: null } as never },
        });
        tab.useComposerDraftStore.getState().setPrompt(chat, "first message");
        expect(tab.flushComposerDraftStorage()).toBe(true);
        const [[name, state]] = [...saved] as [[string, string]];
        const other = JSON.parse(state);
        delete other.state.draftsByThreadKey[chat];
        saved.set(name, JSON.stringify(other));
        if (typedHere) tab.useComposerDraftStore.getState().setPrompt(chat, typedHere);

        const registry = AtomRegistry.make();
        const threadRefsAtom = Atom.make<ReadonlyArray<typeof ref>>([]);
        const shellAtom = Atom.make({ latestRun: null, latestUserMessageAt: "sent" });
        const stop = tab.subscribeDraftThreadPromotion({
          registry,
          threadRefsAtom,
          threadShellAtom: () => shellAtom as never,
        });
        registry.set(threadRefsAtom, [ref]);
        await vi.waitFor(() =>
          expect(tab.useComposerDraftStore.getState().draftThreadsByThreadKey).toEqual({}),
        );
        const { draftsByThreadKey } = tab.useComposerDraftStore.getState();
        expect(draftsByThreadKey[KEY]?.prompt ?? "").toBe(typedHere);
        stop();
        registry.dispose();
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("does not sync an unsent new chat", () => {
    useComposerDraftStore.getState().setPrompt(ref, "new chat");
    useComposerDraftStore.setState({ draftThreadsByThreadKey: { [KEY]: {} as never } });
    expect(webThreadDraftStore.keys()).toEqual([]);
    expect(webThreadDraftStore.read(KEY)).toBeNull();
  });
});
