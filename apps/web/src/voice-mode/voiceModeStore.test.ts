import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";

import { VoiceInputSession, type VoiceRecordingContext } from "../speech/voiceInputSession";
import * as mode from "./voiceModeStore";

const fixture = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  listeners: new Map<string, Set<() => void>>(),
  play: vi.fn(async () => {}),
  stop: vi.fn(),
  transcribe: vi.fn(),
  record: vi.fn(),
  prepare: vi.fn(),
  level: (_value: number) => {},
  notices: vi.fn(),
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
vi.mock("../speech/readAloud", () => ({
  readAloudController: {
    getSnapshot: () => ({ id: null, status: "idle" }),
    subscribe: () => () => {},
    start: fixture.play,
    stop: fixture.stop,
  },
}));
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
vi.mock("../components/ui/toast", () => ({ toastManager: { add: fixture.notices } }));

function emit(key: string, value: unknown) {
  if (key === "detail") {
    const data = Option.getOrNull((value as { data: Option.Option<unknown> }).data);
    emit("quiet", data ? { projection: data } : null);
  }
  fixture.values.set(key, value);
  for (const listener of [...(fixture.listeners.get(key) ?? [])]) listener();
}
const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));
const shell = (runId: string | null = null, status = "running") => ({
  latestRun: runId ? { runId, status } : null,
});
const flush = () => vi.advanceTimersByTimeAsync(0);
const send = vi.fn(async (_text: string, _id: MessageId, _current: () => boolean) => true);
let session: VoiceInputSession;
let leave: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.clearAllMocks();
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
  leave = mode.registerVoiceModeHost({
    threadRef: ref,
    view: window,
    source: () => ({ session, context: { cleanup: false } as VoiceRecordingContext }),
    submit: send,
    openVoiceSettings: () => {},
  });
  mode.enableVoiceMode(ref);
});

afterEach(async () => {
  mode.disableVoiceMode();
  leave();
  await flush();
  session.dispose();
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
  expect(send).toHaveBeenCalledExactlyOnceWith("yes", expect.any(String), expect.any(Function));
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
    expect(fixture.play).not.toHaveBeenCalled();
    if (reason === "leave") {
      leave = mode.registerVoiceModeHost({
        threadRef: ref,
        view: window,
        source: () => null,
        submit: send,
        openVoiceSettings: () => {},
      });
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

it("ignores foreign, streaming, partial, missing-phase and asynchronous replies", async () => {
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  const id = send.mock.calls[0]![1];
  const row = (runId: string, phase?: string, extra = {}) => ({
    item: {
      type: "assistant_message",
      runId,
      phase,
      status: "completed",
      messageId: runId,
      text: runId,
      ...extra,
    },
  });
  emit("rows", [
    row("foreign", "final_answer"),
    row("mine", "commentary"),
    row("mine"),
    row("mine", "partial_answer"),
    row("mine", "final_answer", { delivery: "async" }),
    row("mine", "final_answer", { streaming: true }),
  ]);
  emit("detail", {
    data: Option.some({
      runs: [
        { id: "foreign", userMessageId: "other", status: "completed" },
        { id: "mine", userMessageId: id, status: "completed" },
      ],
    }),
  });
  await flush();
  expect(fixture.play).not.toHaveBeenCalled();
  emit("rows", [row("mine", "final_answer")]);
  await flush();
  expect(fixture.play).toHaveBeenCalledExactlyOnceWith(
    "env:thread:mine",
    "mine",
    expect.anything(),
  );
  expect(fixture.record).toHaveBeenCalledOnce();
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

it("requires a local press in every client even with the same level stream", async () => {
  const first = fixture.level;
  vi.resetModules();
  const second = await import("./voiceModeStore");
  const { VoiceInputSession: OtherSession } = await import("../speech/voiceInputSession");
  const other = new OtherSession(session.key, {} as never);
  const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("other"));
  const otherSend = vi.fn(async () => true);
  const close = second.registerVoiceModeHost({
    threadRef: otherRef,
    view: window,
    source: () => ({ session: other, context: { cleanup: false } as VoiceRecordingContext }),
    submit: otherSend,
    openVoiceSettings: () => {},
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
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  const id = send.mock.calls[0]![1];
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
  expect(fixture.play).not.toHaveBeenCalled();
});

it("preserves a short take with no meter sample when the command fails", async () => {
  send.mockResolvedValueOnce(false);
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
  send.mockImplementationOnce(async (_text, _id, current) => {
    await save.promise;
    delivered = current();
    return delivered;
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
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  const id = send.mock.calls[0]![1];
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
  expect(fixture.play).toHaveBeenCalledExactlyOnceWith(
    "env:thread:reply",
    "done",
    expect.anything(),
  );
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
    const press = mode.pressVoiceMode(ref)!;
    await flush();
    mode.releaseVoiceMode(ref, press);
    await flush();
    const id = send.mock.calls[0]![1];
    const answer = {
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
          ...answer,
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
    expect(fixture.play).not.toHaveBeenCalled();
    emit("rows", [{ item: answer }]);
    await flush();
    expect(fixture.play).toHaveBeenCalledExactlyOnceWith(
      "env:thread:answer",
      "done",
      expect.anything(),
    );
  },
);

it("releases the hold button when an observed run disappears from the thread", async () => {
  const press = mode.pressVoiceMode(ref)!;
  await flush();
  mode.releaseVoiceMode(ref, press);
  await flush();
  const id = send.mock.calls[0]![1];
  emit("detail", {
    data: Option.some({ runs: [{ id: "run", userMessageId: id, status: "running" }] }),
  });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mode.getVoiceModeView().phase).toBe("working");
  emit("detail", { data: Option.some({ runs: [] }) });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mode.getVoiceModeView().phase).toBe("ready");
  expect(fixture.play).not.toHaveBeenCalled();
  expect(fixture.listeners.get("detail")?.size).toBe(0);
});

it("binds a hold and its focus changes to the window that enabled it", async () => {
  const otherSend = vi.fn(async () => true);
  const other = new EventTarget() as Window;
  const close = mode.registerVoiceModeHost({
    threadRef: ref,
    view: other,
    source: () => ({ session, context: { cleanup: false } as VoiceRecordingContext }),
    submit: otherSend,
    openVoiceSettings: () => {},
  });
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
