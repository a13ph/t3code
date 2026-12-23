// oxlint-disable t3code/no-mock-soup-in-tests -- The store under test is real; native modules and the server connection cannot load in Node.
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
    list() {
      return [];
    }
  },
  File: class {
    exists = false;
    create() {}
    write() {}
  },
  FileMode: {},
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("react-native", () => ({ AppState: { addEventListener: vi.fn() } }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../lib/attachmentUpload", () => ({ releasePendingAttachmentUploads: vi.fn() }));
vi.mock("./assets", () => ({ assetEnvironment: {} }));
vi.mock("./attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("./server", () => ({ serverEnvironment: {} }));
vi.mock("./session", () => ({ environmentSession: {} }));

import { appAtomRegistry } from "./atom-registry";
import { setComposerDictating } from "./composer-busy";
import { mobileThreadDraftStore } from "./thread-draft-sync";
import {
  captureComposerDraftInsertion,
  type ComposerDraft,
  composerDraftsAtom,
  getComposerDraftSnapshot,
  moveComposerDraftContent,
  rememberComposerDraftSelection,
  setComposerDraftText,
} from "./use-composer-drafts";

const KEY = scopedThreadKey(scopeThreadRef(EnvironmentId.make("server"), ThreadId.make("thread")));

const terminal: ComposerContextRecord = {
  version: 1,
  kind: "terminal",
  contextId: ComposerContextId.make("from_the_desk"),
  label: "Terminal 1 lines 1-2",
  terminalId: "term-1",
  terminalLabel: "Terminal 1",
  lineStart: 1,
  lineEnd: 2,
  text: "npm test\nfailed",
};
const chip = formatComposerContextReference({
  kind: "terminal",
  contextId: terminal.contextId,
  label: "Terminal 1 lines 1-2",
});

describe("mobile thread drafts", () => {
  beforeEach(() => {
    appAtomRegistry.set(composerDraftsAtom, {});
  });

  it("shows another device's text and tells about edits made here", () => {
    const listener = vi.fn();
    const unsubscribe = mobileThreadDraftStore.subscribe(listener);
    mobileThreadDraftStore.apply(KEY, { text: "from the desk", records: [] });
    expect(mobileThreadDraftStore.read(KEY)).toEqual({ text: "from the desk", records: [] });
    expect(mobileThreadDraftStore.keys()).toEqual([KEY]);
    listener.mockClear();
    setComposerDraftText(KEY, "from the desk, continued");
    expect(mobileThreadDraftStore.read(KEY)?.text).toBe("from the desk, continued");
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });

  it("puts the caret after another device's text", () => {
    setComposerDraftText(KEY, "start");
    rememberComposerDraftSelection(KEY, "start and more", { start: 5, end: 5 });
    mobileThreadDraftStore.apply(KEY, { text: "start and more", records: [] });
    expect(captureComposerDraftInsertion(KEY)).toMatchObject({ start: 14, end: 14 });
  });

  it("leaves the draft alone during a dictation", () => {
    setComposerDictating(true);
    expect(mobileThreadDraftStore.busy()).toBe(true);
    setComposerDictating(false);
    expect(mobileThreadDraftStore.busy()).toBe(false);
  });

  it("drops the copy left behind when another device moved the draft", () => {
    setComposerDraftText(KEY, "moved");
    setComposerDraftText("other:thread", "moved");
    moveComposerDraftContent(KEY, "other:thread");
    expect(getComposerDraftSnapshot(KEY).text).toBe("");
    expect(getComposerDraftSnapshot("other:thread").text).toBe("moved");
  });

  it("empties the composer when the draft was sent elsewhere", () => {
    setComposerDraftText(KEY, "sent at the desk");
    mobileThreadDraftStore.apply(KEY, { text: "", records: [] });
    expect(mobileThreadDraftStore.read(KEY)).toEqual({ text: "", records: [] });
  });

  it("keeps a chip's record while the text names it, and drops it after", () => {
    const draft = { text: `why? ${chip}`, records: [terminal] };
    mobileThreadDraftStore.apply(KEY, draft);
    expect(mobileThreadDraftStore.read(KEY)).toEqual(draft);
    mobileThreadDraftStore.apply(KEY, { text: "never mind", records: [] });
    expect(mobileThreadDraftStore.read(KEY)).toEqual({ text: "never mind", records: [] });
  });

  it("keeps the files attached here when the text changes elsewhere", () => {
    const attachments = [{ id: "photo" }] as unknown as ComposerDraft["attachments"];
    appAtomRegistry.set(composerDraftsAtom, { [KEY]: { text: "look", attachments } });
    mobileThreadDraftStore.apply(KEY, { text: "look here", records: [] });
    expect(getComposerDraftSnapshot(KEY).attachments).toEqual(attachments);
    expect(mobileThreadDraftStore.read(KEY)?.text).toBe("look here");
  });
});
