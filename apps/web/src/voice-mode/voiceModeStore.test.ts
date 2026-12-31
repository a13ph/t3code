import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_READ_ALOUD_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";

import type { PendingVoiceTake } from "../speech/pendingTakeStore";
import { readAloudController } from "../speech/readAloud";
import {
  backgroundVoiceInput,
  hasPresentedActiveVoiceInput,
  retainVoiceInputSession,
  VoiceInputSession,
  type VoiceInputTarget,
  type VoiceRecordingContext,
} from "../speech/voiceInputSession";
import * as mode from "./voiceModeStore";

const fixture = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  listeners: new Map<string, Set<() => void>>(),
  /** Makes the speech for a text; the default is over as soon as it plays. */
  speak: vi.fn(),
  transcribe: vi.fn(),
  record: vi.fn(),
  prepare: vi.fn(),
  level: (_value: number) => {},
  notices: vi.fn(),
  closeNotice: vi.fn(),
}));

vi.mock("../state/threads", () => ({
  environmentThreadShells: { quietThreadShellAtom: () => "shell" },
  environmentThreadDetails: {
    stateAtom: () => "detail",
    quietThreadAtom: () => "quiet",
    timelineVisibleTurnItemsAtom: () => "rows",
  },
}));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (key: string) => fixture.values.get(key),
    subscribe: (key: string, fn: () => void) => {
      const set = fixture.listeners.get(key) ?? new Set();
      fixture.listeners.set(key, set);
      set.add(fn);
      return () => set.delete(fn);
    },
  },
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ readAloud: { provider: "system" } }),
}));
vi.mock("../speech/readAloud", async () => {
  const { createReadAloudController } = await import("@t3tools/client-runtime/read-aloud");
  // The reader ends every block with a full stop.
  return {
    readAloudController: createReadAloudController((text) =>
      fixture.speak(text.replace(/\.$/, "")),
    ),
  };
});
vi.mock("../speech/voiceConsent", () => ({
  bindAudioGrant: () => () => true,
  readCleanupGrant: () => null,
}));
vi.mock("../speech/browserMicrophones", () => ({ chooseRecordingMicrophone: () => null }));
vi.mock("../speech/runEnvironmentSpeech", () => ({ runEnvironmentSpeech: vi.fn() }));
vi.mock("../speech/browserVoiceInput", () => ({
  createBrowserVoiceInputPlatform(options: { onLevel: (level: number) => void }) {
    fixture.level = options.onLevel;
    return {
      recorder: {
        uri: "memory:take",
        prepareToRecordAsync: fixture.prepare,
        record: fixture.record,
        stop: async () => {},
      },
      transcriber: { prepare: async () => ({ locale: "en", transcribe: fixture.transcribe }) },
      cancelRecording() {},
      deleteRecording() {},
    };
  },
}));
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: fixture.notices, close: fixture.closeNotice },
}));

function emit(key: string, value: unknown) {
  if (key === "detail") {
    const data = Option.getOrNull((value as { data: Option.Option<unknown> }).data);
    emit("quiet", data ? { projection: data } : null);
  }
  fixture.values.set(key, value);
  for (const listener of Array.from(fixture.listeners.get(key) ?? [])) listener();
}
const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));
const shell = (runId: string | null = null, status = "running") => ({
  latestRun: runId ? { runId, status } : null,
});
const flush = () => vi.advanceTimersByTimeAsync(0);
const send = vi.fn<mode.VoiceModeHost["submit"]>();
const open = vi.fn();
const openVoiceSettings = vi.fn();
let source: () => mode.VoiceModeSource;
let session: VoiceInputSession;
let leave: () => void;
let release: () => void;

function playback(finished: Promise<void> = Promise.resolve()): SpeechPlayback {
  const stopped = Promise.withResolvers<void>();
  return {
    play: async () => {},
    pause: () => {},
    stop: stopped.resolve,
    finished: Promise.race([finished, stopped.promise]),
  };
}
const ready = (of: VoiceInputSession): mode.VoiceModeSource => ({
  kind: "ready",
  session: of,
  context: { cleanup: false } as VoiceRecordingContext,
});
const register = (extra: Partial<mode.VoiceModeHost> = {}) =>
  mode.registerVoiceModeHost({
    threadRef: ref,
    view: window,
    label: () => "Garden plans",
    open,
    source: () => source(),
    submit: send,
    openVoiceSettings,
    ...extra,
  });

/** Holds, lets go, and returns the message that was sent. */
async function speak() {
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  return send.mock.lastCall![0];
}
const answer = (runId: string, text: string, extra = {}) => ({
  item: {
    type: "assistant_message",
    runId,
    messageId: `${runId}-${text}`,
    status: "completed",
    streaming: false,
    text,
    ...extra,
  },
});
const thread = (...runs: ReadonlyArray<Record<string, unknown>>) =>
  emit("detail", { data: Option.some({ runs }) });
/** Titles of the notices shown, in order. */
const noticed = () => fixture.notices.mock.calls.map(([notice]) => notice.title);
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.clearAllMocks();
  send.mockReset().mockResolvedValue({ kind: "sent" });
  fixture.speak.mockReset().mockImplementation(async () => playback());
  fixture.notices.mockReturnValue("notice");
  fixture.values.clear();
  fixture.listeners.clear();
  fixture.transcribe.mockReset().mockResolvedValue("yes");
  fixture.prepare.mockReset().mockResolvedValue(undefined);
  emit("shell", shell());
  emit("detail", { data: Option.none() });
  emit("rows", []);
  session = new VoiceInputSession(
    {
      environmentId: ref.environmentId,
      grantId: "grant",
      cloudModel: undefined,
      cloudProvider: undefined,
    },
    {} as never,
  );
  // The composer holds the destination's session while it is mounted.
  release = retainVoiceInputSession(session);
  source = () => ready(session);
  leave = register();
  mode.enableVoiceMode(ref);
});

afterEach(async () => {
  mode.enableVoiceMode(ref);
  mode.discardVoiceDraft(ref);
  mode.disableVoiceMode();
  leave();
  readAloudController.stop();
  await flush();
  release();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("arms silently, ignores noise and pauses, and sends a short take only on its own release", async () => {
  await flush();
  expect(fixture.record).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  expect(fixture.record).toHaveBeenCalledOnce();
  expect(session.getSnapshot().target?.readDraft()?.text).toBe("");
  for (const level of [0, 0.6, 0.6, 0, 0.6, 0]) {
    fixture.level(level);
    await vi.advanceTimersByTimeAsync(125_000);
  }
  mode.releaseVoiceMode(ref, Symbol());
  expect(send).not.toHaveBeenCalled();
  expect(session.state.phase).toBe("recording");
  mode.releaseVoiceMode(ref, press);
  mode.releaseVoiceMode(ref, press);
  await flush();
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: "yes" }),
    expect.any(Function),
  );
  expect(session.state.phase).toBe("idle");
});

it.each(["blur", "phone", "approval", "leave", "end"])(
  "keeps the transcript after %s",
  async (reason) => {
    const press = mode.pressVoiceMode(ref)!;
    await flush();
    if (reason === "blur") window.dispatchEvent(new Event("blur"));
    if (reason === "phone") emit("shell", shell("other"));
    if (reason === "approval") emit("shell", { ...shell(), hasPendingApprovals: true });
    if (reason === "leave") leave();
    if (reason === "end") mode.disableVoiceMode();
    mode.releaseVoiceMode(ref, press);
    await flush();
    expect(session.state.phase).toBe("idle");
    expect(send).not.toHaveBeenCalled();
    expect(fixture.speak).not.toHaveBeenCalled();
    if (reason === "leave") {
      leave = register();
    }
    emit("shell", shell());
    mode.enableVoiceMode(ref);
    expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
    mode.discardVoiceDraft(ref);
  },
);

it("withdraws a release during transcription when another turn arrives", async () => {
  const pending = Promise.withResolvers<string>();
  fixture.transcribe.mockReturnValue(pending.promise);
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  emit("shell", shell("remote"));
  pending.resolve("local");
  await flush();
  expect(send).not.toHaveBeenCalled();
  emit("shell", shell("remote", "completed"));
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "local" });
  mode.discardVoiceDraft(ref);
});

it("does not start late when released before the recorder is ready", async () => {
  const pending = Promise.withResolvers<void>();
  fixture.prepare.mockReturnValue(pending.promise);
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  pending.resolve();
  await flush();
  expect(fixture.record).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(noticed()).toEqual(["Nothing was recorded"]);
});

it("says so when a hold ends before the recorder is ready", async () => {
  const pending = Promise.withResolvers<void>();
  fixture.prepare.mockReturnValue(pending.promise);
  mode.pressVoiceMode(ref);
  await flush();
  window.dispatchEvent(new Event("blur"));
  pending.resolve();
  await flush();
  expect(session.state.phase).toBe("idle");
  expect(noticed()).toEqual(["Nothing was recorded"]);
});

it("keeps failed transcription for explicit retry and waits for Send", async () => {
  fixture.transcribe.mockRejectedValueOnce(
    new VoiceTranscriptionError({
      code: "transcription-failed",
      message: "failed",
      retryable: false,
    }),
  );
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  expect(session.state.recordingKept).toBe(true);
  mode.retryVoiceDraft(ref);
  await flush();
  expect(fixture.record).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
  mode.sendVoiceDraft(ref);
  await flush();
  expect(send).toHaveBeenCalledOnce();
});

it("reads an answer its provider gave no phase, and nothing before it is complete", async () => {
  const { messageId } = await speak();
  emit("rows", [
    answer("foreign", "theirs", { phase: "final_answer" }),
    answer("mine", "looking", { phase: "commentary" }),
    answer("mine", "half", { status: "running", streaming: true }),
  ]);
  thread(
    { id: "foreign", userMessageId: "other", status: "completed" },
    { id: "mine", userMessageId: messageId, status: "completed" },
  );
  await flush();
  expect(fixture.speak).not.toHaveBeenCalled();
  emit("rows", [
    { item: { type: "user_message", runId: "mine", messageId, text: "yes" } },
    answer("mine", "looking", { phase: "commentary" }),
    answer("mine", "done"),
    answer("mine", "later", { delivery: "async" }),
  ]);
  await flush();
  expect(fixture.speak.mock.calls).toEqual([["done"]]);
  expect(fixture.record).toHaveBeenCalledOnce();
  expect(mode.getVoiceModeView().phase).toBe("ready");
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves an ordinary recording and its draft untouched", async () => {
  const commitDraft = vi.fn();
  await session.start({
    ownerKey: "typed",
    label: null,
    persistent: true,
    open: null,
    readContext: () => ({ cleanup: false }) as VoiceRecordingContext,
    readDraft: () => ({ text: "typed", selection: { start: 5, end: 5 } }),
    commitDraft,
  });
  expect(mode.pressVoiceMode(ref)).toBeNull();
  mode.disableVoiceMode();
  expect(session.state.phase).toBe("recording");
  await session.stop();
  expect(commitDraft).toHaveBeenCalledWith("typed yes", expect.anything());
  expect(send).not.toHaveBeenCalled();
});

it("leaves a take kept from before a restart to its own draft", async () => {
  const held = { delivered: vi.fn(), answered: vi.fn(), forget: vi.fn(), release: vi.fn() };
  const commitDraft = vi.fn();
  const draft = { text: "typed", selection: { start: 5, end: 5 } };
  const target: VoiceInputTarget = {
    ownerKey: "typed",
    label: null,
    persistent: true,
    restored: ref.environmentId,
    open: null,
    readContext: () => ({ cleanup: false }) as VoiceRecordingContext,
    readDraft: () => draft,
    commitDraft,
  };
  // Recorded for another destination, so it waits for a press of its own.
  const kept = { grantId: "older", draft, audio: new Blob(["take"]) } as PendingVoiceTake;
  await session.resume(target, kept, held);
  expect(mode.pressVoiceMode(ref)).toBeNull();
  await flush();
  expect(noticed()).toEqual(["Could not start voice input"]);
  mode.disableVoiceMode();
  await flush();
  expect(session.state).toMatchObject({ phase: "error", recordingKept: true });
  expect(held.forget).not.toHaveBeenCalled();
  await session.start(target);
  expect(commitDraft).toHaveBeenCalledWith("typed yes", expect.anything());
  expect(held.delivered).toHaveBeenCalledOnce();
  expect(fixture.record).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("requires a local press in every client even with the same level stream", async () => {
  const first = fixture.level;
  vi.resetModules();
  const second = await import("./voiceModeStore");
  const { VoiceInputSession: OtherSession } = await import("../speech/voiceInputSession");
  const other = new OtherSession(session.key, {} as never);
  const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("other"));
  const otherSend = vi.fn(async () => ({ kind: "sent" }) as const);
  const close = second.registerVoiceModeHost({
    threadRef: otherRef,
    view: window,
    label: () => null,
    open,
    source: () => ready(other),
    submit: otherSend,
    openVoiceSettings,
  });
  try {
    second.enableVoiceMode(otherRef);
    const press = mode.pressVoiceMode(ref)!;
    await flush();
    for (const level of [0, 0.5, 0.5, 0]) {
      first(level);
      fixture.level(level);
      await vi.advanceTimersByTimeAsync(1_500);
    }
    second.releaseVoiceMode(otherRef, press);
    expect(other.state.phase).toBe("idle");
    mode.releaseVoiceMode(ref, press);
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(otherSend).not.toHaveBeenCalled();
    expect(fixture.record).toHaveBeenCalledOnce();
  } finally {
    close();
    other.dispose();
  }
});

it("cancels the reply lookup on End and never falls back to interim text", async () => {
  const { messageId: id } = await speak();
  emit("rows", [
    { item: { type: "assistant_message", runId: "a", phase: "commentary", text: "interim" } },
  ]);
  emit("detail", {
    data: Option.some({ runs: [{ id: "a", userMessageId: id, status: "completed" }] }),
  });
  expect(vi.getTimerCount()).toBe(1);
  mode.disableVoiceMode();
  expect(vi.getTimerCount()).toBe(0);
  expect(fixture.listeners.get("rows")?.size).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fixture.speak).not.toHaveBeenCalled();
});

it("preserves a short take with no meter sample when the command fails", async () => {
  send.mockResolvedValueOnce({ kind: "not-sent", reason: "Not connected." });
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
  expect(send).toHaveBeenCalledOnce();
  mode.discardVoiceDraft(ref);
});

it("does not grant a late decision even when it clears before the settings save", async () => {
  const save = Promise.withResolvers<void>();
  let delivered = false;
  send.mockImplementationOnce(async (_turn, current) => {
    await save.promise;
    delivered = current();
    return { kind: "not-sent", reason: "The thread changed." };
  });
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  emit("shell", { ...shell(), hasPendingUserInput: true });
  emit("shell", shell());
  save.resolve();
  await flush();
  expect(delivered).toBe(false);
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
  mode.discardVoiceDraft(ref);
});

it("keeps a take when a short word produced an empty transcript", async () => {
  fixture.transcribe.mockResolvedValueOnce("");
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  expect(send).not.toHaveBeenCalled();
  expect(session.state.recordingKept).toBe(true);
  expect(mode.getVoiceModeView().phase).toBe("retry");
  mode.retryVoiceDraft(ref);
  await flush();
  expect(fixture.record).toHaveBeenCalledOnce();
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
  expect(send).not.toHaveBeenCalled();
  mode.discardVoiceDraft(ref);
});

it("reads the matching completed run even if the shell still says it is running", async () => {
  const { messageId: id } = await speak();
  emit("shell", shell("local"));
  emit("rows", [
    {
      item: {
        type: "assistant_message",
        phase: "final_answer",
        runId: "local",
        messageId: "reply",
        status: "completed",
        text: "done",
      },
    },
  ]);
  emit("detail", {
    data: Option.some({ runs: [{ id: "local", userMessageId: id, status: "completed" }] }),
  });
  await flush();
  emit("shell", shell("local", "completed"));
  await flush();
  expect(fixture.speak.mock.calls).toEqual([["done"]]);
  expect(fixture.record).toHaveBeenCalledOnce();
});

it.each(["settle", "runtime", "queue", "compact"])(
  "withdraws the release when the thread changes during capture (%s)",
  async (event) => {
    const press = mode.pressVoiceMode(ref)!;
    await flush();
    expect(session.state.phase).toBe("recording");
    if (event === "settle") emit("shell", { ...shell(), settledOverride: "settled" });
    if (event === "runtime")
      emit("shell", { ...shell(), runtime: { activeRunId: "other", status: "running" } });
    if (event === "queue" || event === "compact")
      emit("detail", {
        data: Option.some({
          runs: [{ id: event, status: event === "queue" ? "queued" : "running" }],
        }),
      });
    emit("shell", shell());
    emit("detail", { data: Option.some({ runs: [] }) });
    mode.releaseVoiceMode(ref, press);
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
    mode.discardVoiceDraft(ref);
  },
);

it("keeps a frozen page's take even if release arrives after resume", async () => {
  const page = new EventTarget();
  Object.assign(window, { document: page });
  mode.enableVoiceMode(ref);
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  expect(session.state.phase).toBe("recording");
  page.dispatchEvent(new Event("freeze"));
  const stopped = session.state.phase;
  page.dispatchEvent(new Event("resume"));
  mode.releaseVoiceMode(ref, press);
  await flush();
  expect(stopped).not.toBe("recording");
  expect(send).not.toHaveBeenCalled();
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
  mode.discardVoiceDraft(ref);
});

it.each(["superseded", "interrupted", "omitted", "steered"])(
  "waits for the completed answer from the last provider turn (%s)",
  async (kind) => {
    const { messageId: id } = await speak();
    const reply = {
      type: "assistant_message",
      runId: "mine",
      providerTurnId: "last",
      phase: "final_answer",
      messageId: "answer",
      status: "completed",
      streaming: false,
      text: "done",
    };
    emit("rows", [
      {
        item: {
          ...reply,
          text: "stale",
          providerTurnId: kind === "superseded" ? "first" : "last",
          status: kind === "interrupted" ? "interrupted" : "completed",
          ...(kind === "omitted" ? { textOmitted: true } : {}),
        },
      },
      ...(kind === "steered"
        ? [{ item: { type: "user_message", runId: "mine", messageId: "follow-up" } }]
        : []),
    ]);
    emit("detail", {
      data: Option.some({
        runs: [{ id: "mine", userMessageId: id, status: "completed", activeAttemptId: "a" }],
        providerTurns: [
          { id: "first", ordinal: 1, runAttemptId: "a", status: "completed" },
          { id: "last", ordinal: 2, runAttemptId: "a", status: "completed" },
        ],
      }),
    });
    await flush();
    expect(fixture.speak).not.toHaveBeenCalled();
    emit("rows", [{ item: reply }]);
    await flush();
    expect(fixture.speak.mock.calls).toEqual([["done"]]);
  },
);

it("releases the hold button when an observed run disappears from the thread", async () => {
  const { messageId: id } = await speak();
  emit("detail", {
    data: Option.some({ runs: [{ id: "run", userMessageId: id, status: "running" }] }),
  });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mode.getVoiceModeView().phase).toBe("working");
  emit("detail", { data: Option.some({ runs: [] }) });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mode.getVoiceModeView().phase).toBe("ready");
  expect(fixture.speak).not.toHaveBeenCalled();
  expect(fixture.listeners.get("detail")?.size).toBe(0);
});

it("binds a hold and its focus changes to the window that enabled it", async () => {
  const otherSend = vi.fn(async () => ({ kind: "sent" }) as const);
  const other = new EventTarget() as Window;
  const close = register({ view: other, submit: otherSend });
  try {
    mode.enableVoiceMode(ref, window);
    expect(mode.getVoiceModeView(other).phase).toBe("off");
    expect(mode.pressVoiceMode(ref, other)).toBeNull();
    const press = mode.pressVoiceMode(ref, window)!;
    await flush();
    expect(session.state.phase).toBe("recording");
    window.dispatchEvent(new Event("blur"));
    mode.releaseVoiceMode(ref, press);
    await flush();
    expect(otherSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes" });
    mode.sendVoiceDraft(ref);
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(otherSend).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("reads an answer a later one went on past, then the later one", async () => {
  const { messageId } = await speak();
  emit("rows", [
    answer("mine", "the plan", { phase: "final_answer" }),
    { item: { type: "user_message", runId: "mine", messageId: "steer", text: "and?" } },
    answer("mine", "the rest"),
  ]);
  thread({ id: "mine", userMessageId: messageId, status: "completed" });
  await flush();
  expect(fixture.speak.mock.calls).toEqual([["the plan"], ["the rest"]]);
});

it.each(["end", "escape", "approval", "stop"])("keeps hold of its own voice (%s)", async (how) => {
  fixture.speak.mockImplementation(async () => playback(new Promise(() => {})));
  const { messageId } = await speak();
  emit("rows", [
    answer("mine", "the plan", { phase: "final_answer" }),
    { item: { type: "user_message", runId: "mine", messageId: "steer", text: "and?" } },
    answer("mine", "the rest", { phase: "final_answer" }),
  ]);
  thread({ id: "mine", userMessageId: messageId, status: "completed" });
  await flush();
  expect(mode.getVoiceModeView().phase).toBe("speaking");
  expect(readAloudController.getSnapshot().status).toBe("playing");
  if (how === "end") mode.disableVoiceMode(ref);
  if (how === "escape") expect(mode.voiceModeTakesEscape(ref, window)).toBe(true);
  if (how === "approval") emit("shell", { ...shell(), hasPendingApprovals: true });
  if (how === "stop") readAloudController.stop();
  await flush();
  expect(readAloudController.getSnapshot().status).toBe("idle");
  expect(fixture.speak).toHaveBeenCalledOnce();
});

it.each(["jump", "dictation"])(
  "reads on or gives way during the first of two (%s)",
  async (how) => {
    const parts: Array<() => void> = [];
    fixture.speak.mockImplementation(async () => {
      const part = Promise.withResolvers<void>();
      parts.push(part.resolve);
      return playback(part.promise);
    });
    const { messageId } = await speak();
    emit("rows", [
      answer("mine", "the plan", { phase: "final_answer" }),
      { item: { type: "user_message", runId: "mine", messageId: "steer", text: "and?" } },
      answer("mine", "the rest"),
    ]);
    thread({ id: "mine", userMessageId: messageId, status: "completed" });
    await flush();
    if (how === "jump") {
      void readAloudController.jump(readAloudController.getSnapshot().id!, 0);
      await flush();
      parts[1]!();
      await flush();
      expect(fixture.speak.mock.calls).toEqual([["the plan"], ["the plan"], ["the rest"]]);
    } else {
      void session.start({
        ownerKey: "typed",
        label: null,
        persistent: true,
        open: null,
        readContext: () => ({ cleanup: false }) as VoiceRecordingContext,
        readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
        commitDraft: () => {},
      });
      await flush();
      expect(readAloudController.getSnapshot().status).toBe("idle");
      expect(fixture.speak).toHaveBeenCalledOnce();
      session.cancel();
    }
  },
);

it.each(["before", "during"])(
  "reads the answer while a take from before a restart is sent again (%s)",
  async (when) => {
    const part = Promise.withResolvers<void>();
    fixture.speak.mockImplementation(async () => playback(part.promise));
    const { messageId } = await speak();
    const transcript = Promise.withResolvers<string>();
    const commitDraft = vi.fn();
    const held = { delivered: vi.fn(), answered: vi.fn(), forget: vi.fn(), release: vi.fn() };
    const draft = { text: "", selection: { start: 0, end: 0 } };
    const kept = { grantId: "grant", draft, audio: new Blob(["take"]) } as PendingVoiceTake;
    const restore = async () => {
      fixture.transcribe.mockReturnValueOnce(transcript.promise);
      void session.resume(
        {
          ownerKey: "typed",
          label: null,
          persistent: true,
          restored: ref.environmentId,
          open: null,
          readContext: () => ({ cleanup: false }) as VoiceRecordingContext,
          readDraft: () => draft,
          commitDraft,
        },
        kept,
        held,
      );
      await flush();
      expect(session.state.phase).toBe("transcribing");
    };
    if (when === "before") await restore();
    emit("rows", [answer("mine", "the plan", { phase: "final_answer" })]);
    thread({ id: "mine", userMessageId: messageId, status: "completed" });
    await flush();
    if (when === "during") await restore();
    expect(fixture.speak.mock.calls).toEqual([["the plan"]]);
    expect(readAloudController.getSnapshot().status).toBe("playing");
    transcript.resolve("spoken before");
    await flush();
    expect(commitDraft).toHaveBeenCalledWith("spoken before", expect.anything());
    expect(readAloudController.getSnapshot().status).toBe("playing");
    part.resolve();
    await flush();
  },
);

it("ends a reading still being prepared after an earlier one failed", async () => {
  const { messageId } = await speak();
  fixture.speak.mockRejectedValueOnce(new Error("No voice server"));
  await readAloudController.start("other", "theirs", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  const speaking = Promise.withResolvers<void>();
  const unsubscribe = mode.subscribeVoiceMode(() => {
    if (mode.getVoiceModeView().phase === "speaking") speaking.resolve();
  });
  // An emoji's words take a moment to load.
  emit("rows", [answer("mine", "party 🎉")]);
  thread({ id: "mine", userMessageId: messageId, status: "completed" });
  await speaking.promise;
  unsubscribe();
  expect(fixture.speak).toHaveBeenCalledOnce();
  mode.disableVoiceMode(ref);
  await vi.dynamicImportSettled();
  await flush();
  expect(fixture.speak).toHaveBeenCalledOnce();
});

it("reports a reading that failed", async () => {
  fixture.speak.mockRejectedValueOnce(new Error("No voice server"));
  const { messageId } = await speak();
  emit("rows", [answer("mine", "done", { phase: "final_answer" })]);
  thread({ id: "mine", userMessageId: messageId, status: "completed" });
  await flush();
  expect(fixture.notices).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: "Could not read aloud", description: "No voice server" }),
  );
  expect(mode.getVoiceModeView().phase).toBe("ready");
});

it("still reads the answer after a decision interrupted its run", async () => {
  const { messageId } = await speak();
  thread({ id: "mine", userMessageId: messageId, status: "running" });
  emit("shell", { ...shell("mine"), hasPendingApprovals: true });
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "paused", reason: "approval" });
  emit("rows", [answer("mine", "done", { phase: "final_answer" })]);
  thread({ id: "mine", userMessageId: messageId, status: "completed" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fixture.speak).not.toHaveBeenCalled();
  emit("shell", shell("mine", "completed"));
  await flush();
  expect(fixture.speak.mock.calls).toEqual([["done"]]);
});

it.each(["blur", "hidden", "freeze"])("sends words already let go despite %s", async (event) => {
  const page = Object.assign(new EventTarget(), { hidden: false });
  Object.assign(window, { document: page });
  mode.enableVoiceMode(ref);
  const words = Promise.withResolvers<string>();
  fixture.transcribe.mockReturnValue(words.promise);
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  if (event === "blur") window.dispatchEvent(new Event("blur"));
  if (event === "freeze") page.dispatchEvent(new Event("freeze"));
  if (event === "hidden") {
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
  }
  words.resolve("yes");
  await flush();
  expect(send).toHaveBeenCalledOnce();
});

it("keeps words that arrive after leaving, and opens their thread from the notice", async () => {
  const words = Promise.withResolvers<string>();
  fixture.transcribe.mockReturnValue(words.promise);
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  leave();
  // The pill for recordings out of sight takes over, and names the thread.
  expect(hasPresentedActiveVoiceInput()).toBe(false);
  // Escape in the thread shown now belongs to that thread, not to words already let go.
  expect(backgroundVoiceInput()).toBeNull();
  expect(session.getSnapshot().target?.label).toBe("Garden plans");
  words.resolve("water them");
  await flush();
  expect(send).not.toHaveBeenCalled();
  const notice = fixture.notices.mock.lastCall![0];
  expect(notice).toMatchObject({ description: "water them", timeout: 0 });
  expect(notice.title).toContain("Garden plans");
  notice.actionProps.onClick();
  expect(open).toHaveBeenCalledOnce();
  leave = register();
  expect(mode.getVoiceModeView()).toMatchObject({
    phase: "draft",
    text: "water them",
    heldBack: "left",
  });
  expect(fixture.closeNotice).toHaveBeenCalledWith("notice");
});

it("gives the microphone back when a take that is still transcribing is discarded", async () => {
  fixture.transcribe.mockRejectedValue(
    new VoiceTranscriptionError({ code: "unavailable", message: "away", retryable: true }),
  );
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await vi.advanceTimersByTimeAsync(60_000);
  const { heldBack } = mode.getVoiceModeView() as { heldBack?: string };
  mode.discardVoiceDraft(ref);
  await flush();
  expect(session.state.phase).toBe("idle");
  expect(heldBack).toBe("retries");
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "ready", canHold: true });
});

it("replaces a recording without speech with the next press", async () => {
  fixture.transcribe.mockResolvedValueOnce("");
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  const kept = mode.getVoiceModeView();
  const next = mode.pressVoiceMode(ref);
  expect(next).not.toBeNull();
  await flush();
  mode.releaseVoiceMode(ref, next!);
  await flush();
  expect(send).toHaveBeenCalledOnce();
  expect(kept).toMatchObject({ phase: "retry", silent: true, canHold: true });
});

it("leaves no offer to record again after a microphone error", async () => {
  fixture.prepare.mockRejectedValueOnce(new Error("busy"));
  mode.pressVoiceMode(ref);
  await flush();
  expect(noticed()).toEqual(["Voice input failed"]);
  expect(session.state.phase).toBe("idle");
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "ready", canHold: true });
});

it("says why words did not leave, and holds Send while the agent works", async () => {
  send.mockResolvedValueOnce({ kind: "not-sent", reason: "Not connected." });
  const first = await speak();
  expect(noticed()).toEqual([]);
  expect(mode.getVoiceModeView()).toMatchObject({
    phase: "draft",
    refusal: "Not connected.",
    unconfirmed: false,
    blocked: null,
  });
  emit("shell", shell("other"));
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", blocked: "working" });
  mode.sendVoiceDraft(ref);
  await flush();
  expect(send).toHaveBeenCalledOnce();
  emit("shell", shell("other", "completed"));
  mode.sendVoiceDraft(ref);
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.lastCall![0].messageId).not.toBe(first.messageId);
});

it.each(["back", "synced", "turn", "end"])(
  "holds words for a lost connection, and sends them once it is back (%s)",
  async (then) => {
    if (then === "synced") {
      const words = Promise.withResolvers<string>();
      fixture.transcribe.mockReturnValue(words.promise);
      const press = mode.pressVoiceMode(ref)!;
      await flush();
      emit("shell", null);
      mode.releaseVoiceMode(ref, press);
      await flush();
      words.resolve("yes");
      await flush();
    } else {
      send.mockResolvedValueOnce({ kind: "not-sent", reason: "Not connected.", offline: true });
      await speak();
      expect(send).toHaveBeenCalledOnce();
      send.mockClear();
    }
    expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", text: "yes", waits: true });
    if (then === "turn") emit("shell", shell("other", "completed"));
    if (then === "end") {
      mode.disableVoiceMode(ref);
      mode.enableVoiceMode(ref);
    }
    if (then === "synced") emit("shell", shell());
    else mode.sendWaitingVoice(ref);
    await flush();
    if (then === "turn" || then === "end") {
      expect(send).not.toHaveBeenCalled();
      expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", waits: false });
    } else {
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.lastCall![0].text).toBe("yes");
    }
  },
);

it("recovers an unconfirmed transcript after reload and retries only on request", async () => {
  const values = new Map<string, string>();
  Object.assign(window, {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  send.mockResolvedValueOnce({ kind: "unknown" });
  const first = await speak();
  // Without a place no dictation is stored, so a reload cannot bring these words back twice.
  expect(session.ownerKey).toContain("voice-mode:");
  expect(session.getSnapshot().target?.place).toBeUndefined();
  window.dispatchEvent(new Event("pagehide"));
  vi.resetModules();
  const reloaded = await import("./voiceModeStore");
  const unregister = reloaded.registerVoiceModeHost({
    threadRef: ref,
    view: window,
    label: () => "Garden plans",
    open,
    source: () => ({ kind: "setup" }),
    submit: send,
    openVoiceSettings,
  });
  try {
    reloaded.enableVoiceMode(ref);
    reloaded.sendWaitingVoice(ref);
    await flush();
    expect(reloaded.getVoiceModeView()).toMatchObject({
      phase: "draft",
      unconfirmed: true,
      text: first.text,
    });
    expect(send).toHaveBeenCalledOnce();
    reloaded.sendVoiceDraft(ref);
    await flush();
    expect(send.mock.calls.map(([turn]) => turn)).toEqual([first, first]);
    expect(values.size).toBe(0);
  } finally {
    unregister();
  }
});

it("sends again under the same ids while the outcome is unknown", async () => {
  send.mockResolvedValueOnce({ kind: "unknown" });
  const first = await speak();
  // Refused before it left says nothing about the first try.
  send.mockResolvedValueOnce({ kind: "not-sent", reason: "Not connected." });
  mode.sendVoiceDraft(ref);
  await flush();
  expect(send.mock.lastCall![0]).toEqual(first);
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "draft", unconfirmed: true });
  send.mockResolvedValueOnce({ kind: "not-sent", reason: "No.", answered: true });
  mode.sendVoiceDraft(ref);
  await flush();
  expect(send.mock.calls.map(([turn]) => turn)).toEqual([first, first, first]);
  // The server's own refusal is final, and it would repeat it for the same command.
  mode.sendVoiceDraft(ref);
  await flush();
  expect(send.mock.lastCall![0].commandId).not.toBe(first.commandId);
});

it("takes an unconfirmed message for sent once the thread shows it", async () => {
  send.mockResolvedValueOnce({ kind: "unknown" });
  const { messageId } = await speak();
  thread({ id: "mine", userMessageId: messageId, status: "running" });
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "working", text: "" });
  emit("rows", [answer("mine", "done")]);
  thread({ id: "mine", userMessageId: messageId, status: "completed" });
  await flush();
  expect(send).toHaveBeenCalledOnce();
  expect(fixture.speak.mock.calls).toEqual([["done"]]);
});

it("opens Settings only when no destination was chosen", async () => {
  source = () => ({ kind: "unavailable", reason: "Connecting." });
  expect(mode.pressVoiceMode(ref)).toBeNull();
  await flush();
  expect(openVoiceSettings).not.toHaveBeenCalled();
  expect(fixture.notices).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ description: "Connecting." }),
  );
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "ready", canHold: true });
  source = () => ({ kind: "setup" });
  expect(mode.pressVoiceMode(ref)).toBeNull();
  expect(openVoiceSettings).toHaveBeenCalledOnce();
});

it("stays ready while messages wait in a held queue", async () => {
  thread({ id: "held", status: "queued", queueHeld: true });
  emit("shell", { ...shell("held", "queued"), runtime: { activeRunId: null, status: "queued" } });
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "ready", canHold: true });
  expect((await speak()).text).toBe("yes");
  thread({ id: "held", status: "queued", queueHeld: false });
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "working", canHold: false });
});

it("lets go of the control when ordinary dictation follows a cancelled start", async () => {
  const pending = Promise.withResolvers<void>();
  fixture.prepare.mockReturnValueOnce(pending.promise);
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  const typed: VoiceInputTarget = {
    ownerKey: "typed",
    label: null,
    persistent: true,
    open: null,
    readContext: () => ({ cleanup: false }) as VoiceRecordingContext,
    readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
    commitDraft: () => {},
  };
  void session.start(typed);
  pending.resolve();
  await flush();
  expect(session.state.phase).toBe("recording");
  expect(mode.getVoiceModeView()).toMatchObject({ phase: "ready" });
  session.cancel();
});
