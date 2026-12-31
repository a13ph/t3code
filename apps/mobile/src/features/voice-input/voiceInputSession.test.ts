import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
} from "@t3tools/client-runtime/voice-input";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { resetVoiceInputGlobalsForTests } from "../../../../../packages/client-runtime/src/voice-input/controller";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../lib/audioSession";

const audio = vi.hoisted(() => ({
  setMode: vi.fn(async (_mode: unknown) => {}),
  setActive: vi.fn(async (_active: boolean) => {}),
}));
vi.mock("expo-audio", () => ({
  AudioModule: {},
  setAudioModeAsync: audio.setMode,
  setIsAudioActiveAsync: audio.setActive,
}));

import type { PendingVoiceTake } from "./pendingTakeStorage";
import {
  createVoiceInputTarget,
  VoiceInputSession,
  type VoiceInputSessionDependencies,
  type VoiceInputTarget,
  type VoiceRecordingSample,
} from "./voiceInputSession";
import { isComposerDictating } from "../../state/composer-busy";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";

function createSession(
  overrides?: Partial<
    Pick<
      VoiceInputSessionDependencies,
      | "canStart"
      | "configureRecording"
      | "deleteRecording"
      | "keepTake"
      | "readGrantId"
      | "releaseRecording"
      | "sampleRecording"
    >
  >,
) {
  const releaseKeepAwake = vi.fn();
  const keepAwake = vi.fn(() => releaseKeepAwake);
  const publishAudioLevels = vi.fn();
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: vi.fn(async () => {}),
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const prepare = vi.fn(async (): Promise<PreparedVoiceTranscription> => ({
    locale: "en-US",
    transcribe: async () => "spoken text",
  }));
  const session = new VoiceInputSession({
    recorder,
    canStart: () => true,
    getTranscriber: () => ({ prepare }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: vi.fn(async () => {}),
    deleteRecording: vi.fn(),
    sampleRecording: () => null,
    publishAudioLevels,
    keepAwake,
    ...overrides,
  });
  return { session, recorder, prepare, keepAwake, releaseKeepAwake, publishAudioLevels };
}

describe("global voice input", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it.each(["complete"])(
    "protects recording from inline playback and releases its session after %s",
    async (outcome) => {
      const pause = vi.fn();
      const playback = acquireAudioSession("playback", pause);
      await activateAudioSession(playback);
      let recording!: ReturnType<typeof acquireAudioSession>;
      const { session, recorder } = createSession({
        configureRecording: async () => {
          recording = acquireAudioSession("recording");
          try {
            await activateAudioSession(recording, { allowBluetoothRecording: false });
          } catch (error) {
            await releaseAudioSession(recording);
            throw error;
          }
        },
        releaseRecording: () => releaseAudioSession(recording),
      });
      if (outcome === "activation failure") {
        audio.setActive.mockRejectedValueOnce(new Error("Audio activation failed"));
      }
      await session.start(createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 }));
      expect(audio.setMode).toHaveBeenCalledWith(
        expect.objectContaining({ allowsRecording: true, allowBluetoothRecording: false }),
      );
      expect(pause).toHaveBeenCalledOnce();
      expect(isAudioSessionOwner(playback)).toBe(false);
      if (outcome === "complete") {
        expect(recorder.record).toHaveBeenCalledOnce();
        expect(session.controller.currentState.phase).toBe("recording");
        audio.setMode.mockClear();
        audio.setActive.mockClear();
        await releaseAudioSession(playback);
        const blockedPlayback = acquireAudioSession("playback");
        expect(await activateAudioSession(blockedPlayback)).toBe(false);
        await releaseAudioSession(blockedPlayback);
        expect(audio.setMode).not.toHaveBeenCalled();
        expect(audio.setActive).not.toHaveBeenCalled();
        expect(isAudioSessionOwner(recording)).toBe(true);
        await session.controller.stop();
      } else {
        expect(recorder.record).not.toHaveBeenCalled();
        expect(session.controller.currentState.phase).toBe("error");
      }
      expect(audio.setActive).toHaveBeenLastCalledWith(false);
      expect(isAudioSessionOwner(recording)).toBe(false);
      const replay = acquireAudioSession("playback");
      expect(await activateAudioSession(replay)).toBe(true);
      expect(audio.setMode).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ allowBluetoothRecording: false }),
      );
      expect(audio.setActive).toHaveBeenLastCalledWith(true);
      await releaseAudioSession(replay);
      vi.clearAllMocks();
    },
  );

  it.each([{ selection: { start: 6, end: 6 }, expected: "hello spoken text world", cursor: 18 }])(
    "keeps the starting selection $selection after navigation",
    async ({ selection, expected, cursor }) => {
      const { session } = createSession();
      const commit = vi.fn();
      await session.start(createVoiceInputTarget("first", () => "hello world", commit, selection));
      await session.start(
        createVoiceInputTarget("second", () => "other prompt", vi.fn(), { start: 12, end: 12 }),
      );
      await session.controller.stop();
      expect(commit).toHaveBeenCalledWith(
        expected,
        {
          start: cursor,
          end: cursor,
        },
        expect.any(Function),
      );
    },
  );

  it("appends to the starting draft after its screen leaves and another draft opens", async () => {
    const { session, recorder } = createSession();
    const drafts = new Map([
      ["first", "original prompt"],
      ["second", "other prompt"],
    ]);
    let visibleDraft = "first";
    const targetKey = visibleDraft;
    await session.start(
      createVoiceInputTarget(
        targetKey,
        () => drafts.get(targetKey) ?? null,
        (text) => drafts.set(targetKey, text),
        { start: 15, end: 15 },
      ),
    );
    visibleDraft = "second";
    expect(session.controller.currentState.phase).toBe("recording");
    expect(session.getSnapshot().draftHadText).toBe(true);
    expect(recorder.stop).not.toHaveBeenCalled();
    await session.controller.stop();

    expect(drafts.get("first")).toBe("original prompt spoken text");
    expect(session.getSnapshot().draftHadText).toBe(true);
    expect(drafts.get(visibleDraft)).toBe("other prompt");
    expect(session.controller.currentState.phase).toBe("idle");

    await session.start(createVoiceInputTarget("second", () => " ", vi.fn(), { start: 1, end: 1 }));
    expect(session.getSnapshot().draftHadText).toBe(false);
    session.cancel("second");
  });

  it.each(["changed", "removed"] as const)(
    "does not overwrite a %s starting draft",
    async (change) => {
      const { session } = createSession();
      let text: string | null = "first";
      const commit = vi.fn();
      await session.start(
        createVoiceInputTarget("first", () => text, commit, { start: 5, end: 5 }),
      );
      text = change === "removed" ? null : "edited prompt";
      await session.controller.stop();
      expect(commit).not.toHaveBeenCalled();
      expect(session.controller.currentState.error).toContain("draft changed");
    },
  );

  it.each([false, true])("keeps edits made during dictation (draft reset: %s)", async (reset) => {
    const { session } = createSession();
    let text = "";
    let generation = 0;
    const commit = vi.fn<VoiceInputTarget["commitDraft"]>();
    await session.start({
      ...createVoiceInputTarget(
        "first",
        () => text,
        commit,
        () => ({
          start: text.length,
          end: text.length,
        }),
      ),
      readResetGeneration: () => generation,
    });
    text = "typed";
    if (reset) generation++;
    await session.controller.stop();
    if (reset) expect(commit).not.toHaveBeenCalled();
    else {
      expect(commit).toHaveBeenCalledWith(
        "typed spoken text",
        { start: 17, end: 17 },
        expect.any(Function),
      );
      const rebase = commit.mock.calls[0]![2]!;
      expect(
        rebase({ ownerKey: "first", text: "typed!", selection: { start: 1, end: 6 } }),
      ).toEqual({
        kind: "commit",
        text: "typed! spoken text",
        selection: { start: 1, end: 6 },
      });
    }
  });

  it("reconciles a native edit from the reopened draft until native acknowledges the transcript", async () => {
    const { session } = createSession();
    let text = "";
    session.setOwnerFocused("first", true);
    await session.start({
      ...createVoiceInputTarget(
        "first",
        () => text,
        (next) => {
          text = next;
        },
        { start: 0, end: 0 },
      ),
      readResetGeneration: () => 4,
    });
    session.setOwnerFocused("first", false);
    session.setOwnerFocused("first", true);
    const editor = session.dictationEditFor("first");
    text = "typed";
    await session.controller.stop();
    expect(text).toBe("typed spoken text");
    const id = editor.idFor(text);
    expect(id).toBeDefined();
    const edit = { value: "typed!", selection: { start: 6, end: 6 }, dictationId: 0 };
    expect(session.dictationEditFor("other").rebase(edit)).toBeUndefined();
    const merged = editor.rebase(edit);
    expect(merged?.value).toBe("typed! spoken text");
    text = merged!.value;
    expect(editor.idFor(text)).toBe(id);
    expect(editor.rebase({ ...edit, value: text + "!", dictationId: id! })).toBeUndefined();
    expect(editor.idFor(text)).toBeUndefined();
  });

  it("abandons a prepared recorder when dictation was disabled during startup", async () => {
    let enabled = true;
    const releaseRecording = vi.fn(async () => {});
    const { session, recorder } = createSession({ canStart: () => enabled, releaseRecording });
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    recorder.prepareToRecordAsync.mockImplementationOnce(() => {
      preparing.resolve();
      return prepared.promise;
    });
    const target = createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 });
    const starting = session.start(target);
    await preparing.promise;
    enabled = false;
    prepared.resolve();
    await starting;
    expect(recorder.record).not.toHaveBeenCalled();
    expect(releaseRecording).toHaveBeenCalledOnce();
    expect(session.getSnapshot().state.phase).toBe("idle");

    enabled = true;
    await session.start(target);
    expect(recorder.record).toHaveBeenCalledOnce();
    await session.controller.stop();
  });

  it.each([false, true])(
    "can stop while disabled but only starts again after re-enabling dictation (raw audio %s)",
    async (rawAudio) => {
      let enabled = true;
      const { session, recorder, prepare } = createSession({ canStart: () => enabled });
      const transcribe = vi
        .fn(async () => "spoken text")
        .mockRejectedValueOnce(
          new VoiceTranscriptionError({ code: "unavailable", message: "Add an API key." }),
        );
      prepare.mockResolvedValueOnce({ locale: "en-US", transcribe });
      const target = {
        ...createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 }),
        recordingHandler: rawAudio
          ? async () => {
              throw new Error("Recording failed");
            }
          : null,
      };
      await session.start(target);
      enabled = false;
      await session.controller.stop();
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(session.getSnapshot().state.phase).toBe("error");

      await session.retry();
      await session.start(target);
      expect(recorder.record).toHaveBeenCalledOnce();
      expect(session.getSnapshot().state.phase).toBe("error");

      enabled = true;
      await session.retry();
      expect(recorder.record).toHaveBeenCalledOnce();
      if (rawAudio) {
        await session.start(target);
        expect(recorder.record).toHaveBeenCalledTimes(2);
      } else {
        // The kept recording is transcribed again, so nothing is said twice.
        expect(transcribe).toHaveBeenCalledTimes(2);
        expect(session.getSnapshot().state.phase).toBe("idle");
      }
      session.cancel("first");
    },
  );

  it("sends a failed take again by itself and holds a queued send until its text lands", async () => {
    vi.useFakeTimers();
    try {
      const { session, recorder, prepare } = createSession();
      const transcribe = vi
        .fn(async () => "spoken text")
        .mockRejectedValueOnce(new Error("Connection reset"));
      prepare.mockResolvedValueOnce({ locale: "en-US", transcribe });
      let draft = "";
      const send = vi.fn(() => draft);
      await session.start(
        createVoiceInputTarget(
          "first",
          () => draft,
          (text) => {
            draft = text;
          },
          { start: 0, end: 0 },
        ),
      );
      expect(session.queueSend("first", send)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      const { state } = session.getSnapshot();
      expect(resolveVoiceComposerPresentation(state).statusLabel).toBe("Retrying…");
      expect(send).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(send).toHaveReturnedWith("spoken text");
      expect(recorder.record).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a queued send back when retries go on, and still delivers the text", async () => {
    vi.useFakeTimers();
    try {
      const { session, prepare } = createSession();
      const transcribe = vi.fn(async () => "spoken text");
      for (let failure = 0; failure < 6; failure += 1)
        transcribe.mockRejectedValueOnce(new Error("Connection reset"));
      prepare.mockResolvedValueOnce({ locale: "en-US", transcribe });
      let draft = "";
      const send = vi.fn();
      await session.start(
        createVoiceInputTarget(
          "first",
          () => draft,
          (text) => {
            draft = text;
          },
          { start: 0, end: 0 },
        ),
      );
      session.queueSend("first", send);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(session.getSnapshot().pendingSendOwnerKey).toBe("first");
      await vi.advanceTimersByTimeAsync(8_000);
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(draft).toBe("spoken text");
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed take when another draft asks for the microphone", async () => {
    const { session, recorder, prepare } = createSession();
    const transcribe = vi
      .fn(async () => "spoken text")
      .mockRejectedValueOnce(
        new VoiceTranscriptionError({
          code: "transcription-failed",
          message: "No model",
          retryable: false,
        }),
      );
    prepare.mockResolvedValueOnce({ locale: "en-US", transcribe });
    const drafts: Record<string, string> = { first: "", second: "" };
    const target = (owner: string) =>
      createVoiceInputTarget(
        owner,
        () => drafts[owner]!,
        (text) => {
          drafts[owner] = text;
        },
        { start: 0, end: 0 },
      );
    await session.start(target("first"));
    await session.controller.stop();
    expect(session.getSnapshot().state.recordingKept).toBe(true);
    await session.start(target("second"));
    expect(recorder.record).toHaveBeenCalledOnce();
    await session.retry();
    expect(drafts).toEqual({ first: "spoken text", second: "" });
  });

  it("transcribes a kept take when raw audio was switched on since", async () => {
    const { session, recorder, prepare } = createSession();
    const transcribe = vi
      .fn(async () => "spoken text")
      .mockRejectedValueOnce(
        new VoiceTranscriptionError({
          code: "transcription-failed",
          message: "No model",
          retryable: false,
        }),
      );
    prepare.mockResolvedValueOnce({ locale: "en-US", transcribe });
    let draft = "";
    const target = createVoiceInputTarget(
      "first",
      () => draft,
      (text) => {
        draft = text;
      },
      { start: 0, end: 0 },
    );
    await session.start(target);
    await session.controller.stop();
    expect(session.getSnapshot().state.recordingKept).toBe(true);
    const attach = vi.fn(async () => undefined);
    await session.start({ ...target, recordingHandler: attach });
    expect(draft).toBe("spoken text");
    expect(attach).not.toHaveBeenCalled();
    expect(recorder.record).toHaveBeenCalledOnce();
  });

  it("finishes the original draft at the recording limit while it is off screen", async () => {
    const { session, recorder } = createSession();
    const commit = vi.fn();
    await session.start(
      createVoiceInputTarget("first", () => "first", commit, { start: 5, end: 5 }),
    );
    await session.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      error: null,
      url: recorder.uri,
    });
    expect(commit).toHaveBeenCalledWith(
      "first spoken text",
      { start: 17, end: 17 },
      expect.any(Function),
    );
    expect(session.controller.currentState.phase).toBe("idle");
  });

  it.each(["spoken", "silent", "cancelled", "left"] as const)(
    "sends a dictated draft only once the transcript lands (%s)",
    async (outcome) => {
      const { session, prepare } = createSession();
      let finishTranscript!: (text: string) => void;
      const transcribing = new Promise<void>((started) =>
        prepare.mockResolvedValueOnce({
          locale: "en-US",
          transcribe: () =>
            new Promise<string>((resolve) => {
              finishTranscript = resolve;
              started();
            }),
        }),
      );
      let draft = "hello";
      const sentDrafts: string[] = [];
      await session.start(
        createVoiceInputTarget(
          "first",
          () => draft,
          (text) => (draft = text),
          {
            start: 5,
            end: 5,
          },
        ),
      );
      expect(session.queueSend("other", () => sentDrafts.push(draft))).toBe(false);
      expect(session.queueSend("first", () => sentDrafts.push(draft))).toBe(true);
      expect(session.getSnapshot().pendingSendOwnerKey).toBe("first");
      await transcribing;
      const settled = new Promise<void>((resolve) =>
        session.subscribe(() => {
          if (!["transcribing", "post-processing"].includes(session.getSnapshot().state.phase)) {
            resolve();
          }
        }),
      );
      if (outcome === "cancelled") session.cancel("first");
      // Leaving the draft's screen drops the queued send but keeps the transcript.
      if (outcome === "left") session.setOwnerFocused("first", false);
      finishTranscript(outcome === "silent" ? "" : "spoken text");
      await settled;

      const transcribed = outcome === "spoken" || outcome === "left";
      expect(sentDrafts).toEqual(outcome === "spoken" ? ["hello spoken text"] : []);
      expect(draft).toBe(transcribed ? "hello spoken text" : "hello");
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
    },
  );

  it.each(["attached", "cancelled", "failed", "left"] as const)(
    "sends only the draft that received the recording (%s)",
    async (outcome) => {
      const { session, recorder } = createSession();
      const send = vi.fn();
      const saving = Promise.withResolvers<void>();
      const saved = Promise.withResolvers<void>();
      await session.start({
        ...createVoiceInputTarget("first", () => "caption", vi.fn(), { start: 7, end: 7 }),
        recordingHandler: async () => {
          saving.resolve();
          await saved.promise;
          if (outcome === "failed") throw new Error("Recording failed");
          if (outcome === "cancelled") return "cancelled" as const;
        },
      });
      expect(session.queueSend("first", send)).toBe(true);
      expect(session.queueSend("first", send)).toBe(false);
      await saving.promise;
      expect(send).not.toHaveBeenCalled();
      if (outcome === "left") session.setOwnerFocused("first", false);
      const settled = new Promise<void>((resolve) =>
        session.subscribe(() => {
          if (session.getSnapshot().state.phase !== "transcribing") resolve();
        }),
      );
      saved.resolve();
      await settled;
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(outcome === "attached" ? 1 : 0);
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
    },
  );

  it("holds the screen awake and meters only while recording", async () => {
    vi.useFakeTimers();
    try {
      let sample: VoiceRecordingSample = { durationMillis: 0, metering: -100 };
      const { session, keepAwake, releaseKeepAwake, publishAudioLevels } = createSession({
        sampleRecording: () => sample,
      });
      const snapshots: number[] = [];
      session.subscribe(() => snapshots.push(session.getSnapshot().elapsedSeconds));

      await session.start(
        createVoiceInputTarget("first", () => "first", vi.fn(), { start: 5, end: 5 }),
      );
      expect(session.getSnapshot().state.phase).toBe("recording");
      expect(keepAwake).toHaveBeenCalledTimes(1);
      expect(isComposerDictating()).toBe(true);
      // Silence on a silent history publishes nothing.
      expect(publishAudioLevels).not.toHaveBeenCalled();

      sample = { durationMillis: 2_400, metering: 0 };
      vi.advanceTimersByTime(80);
      expect(session.getSnapshot().elapsedSeconds).toBe(2);
      expect(publishAudioLevels).toHaveBeenLastCalledWith(expect.arrayContaining([1]));

      await session.controller.stop();
      expect(releaseKeepAwake).toHaveBeenCalledTimes(1);
      expect(isComposerDictating()).toBe(false);
      const publishedLevels = publishAudioLevels.mock.calls.length;
      const publishedSnapshots = snapshots.length;
      vi.advanceTimersByTime(800);
      expect(publishAudioLevels).toHaveBeenCalledTimes(publishedLevels);
      expect(snapshots).toHaveLength(publishedSnapshots);
      // The finished recording's time stays readable until the next one starts.
      expect(session.getSnapshot().elapsedSeconds).toBe(2);

      sample = { durationMillis: 0, metering: -100 };
      await session.start(
        createVoiceInputTarget("first", () => "first", vi.fn(), { start: 5, end: 5 }),
      );
      expect(session.getSnapshot().elapsedSeconds).toBe(0);
      expect(publishAudioLevels).toHaveBeenLastCalledWith(expect.not.arrayContaining([1]));
      expect(keepAwake).toHaveBeenCalledTimes(2);
      session.dispose();
      expect(releaseKeepAwake).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

  function keptTakes(grantId: string | null = "grant-1") {
    const kept: Array<{
      forget: ReturnType<typeof vi.fn>;
      delivered: ReturnType<typeof vi.fn>;
      uri: string;
      take: { grantId: string | null; draft: PendingVoiceTake["draft"] };
    }> = [];
    const keepTake = vi.fn(({ draft }: { draft: PendingVoiceTake["draft"] }) => {
      const take = {
        uri: `file:///kept-${kept.length}.m4a`,
        take: { grantId, draft },
        forget: vi.fn(),
        delivered: vi.fn(),
      };
      kept.push(take);
      return take;
    });
    return { kept, keepTake };
  }

  /** A draft with its caret after "Hello". */
  function helloDraft(place: VoiceInputTarget["place"] | null = { thread }) {
    const draft = { text: "Hello world" };
    const target: VoiceInputTarget = {
      ...createVoiceInputTarget(
        "thread-a",
        () => draft.text,
        (text) => void (draft.text = text),
        { start: 5, end: 5 },
      ),
      readResetGeneration: () => 0,
      label: "Thread A",
      place: place ?? undefined,
    };
    return { draft, target };
  }

  const refusal = new VoiceTranscriptionError({
    code: "transcription-failed",
    message: "No model",
    retryable: false,
  });

  it("keeps a take before it is sent, until its text is in the draft", async () => {
    const { kept, keepTake } = keptTakes();
    const deleteRecording = vi.fn();
    const { session, prepare } = createSession({ keepTake, deleteRecording });
    const transcript = Promise.withResolvers<string>();
    prepare.mockResolvedValue({ locale: "en-US", transcribe: () => transcript.promise });
    const { draft, target } = helloDraft();
    await session.start(target);
    const stopped = session.controller.stop();
    await vi.waitFor(() => expect(keepTake).toHaveBeenCalledOnce());
    expect(keepTake).toHaveBeenCalledWith({
      uri: "file:///voice.m4a",
      draftKey: "thread-a",
      label: "Thread A",
      thread,
      draft: { text: "Hello world", selection: { start: 5, end: 5 } },
    });
    expect(kept[0]!.delivered).not.toHaveBeenCalled();
    transcript.resolve("spoken");
    await stopped;
    expect(draft.text).toBe("Hello spoken world");
    expect(kept[0]!.delivered).toHaveBeenCalledOnce();
    expect(kept[0]!.forget).not.toHaveBeenCalled();
    expect(deleteRecording).toHaveBeenCalledWith("file:///voice.m4a");
  });

  it.each(["discard", "end of the app", "no stored draft"])(
    "after %s, treats the kept take accordingly",
    async (how) => {
      const { kept, keepTake } = keptTakes();
      const { session, prepare } = createSession({ keepTake });
      prepare.mockResolvedValue({ locale: "en-US", transcribe: () => Promise.reject(refusal) });
      const { target } = helloDraft(how === "no stored draft" ? null : { thread });
      await session.start(target);
      await session.controller.stop();
      expect(session.controller.currentState.recordingKept).toBe(true);
      if (how === "no stored draft") return expect(kept).toEqual([]);
      if (how === "discard") session.cancel("thread-a");
      else session.dispose();
      expect(kept[0]!.forget).toHaveBeenCalledTimes(how === "discard" ? 1 : 0);
    },
  );

  it("sends takes of an earlier run one after another, once voice input is available", async () => {
    let available = false;
    const deleteRecording = vi.fn();
    const { session, prepare, recorder } = createSession({
      canStart: () => available,
      readGrantId: () => "grant-1",
      deleteRecording,
    });
    const spoken: string[] = [];
    prepare.mockResolvedValue({
      locale: "en-US",
      transcribe: async (uri) => {
        spoken.push(uri);
        return `spoken${spoken.length}`;
      },
    });
    const { kept, keepTake } = keptTakes();
    const { draft, target } = helloDraft();
    const waiting = [1, 2].map(() => {
      const take = keepTake({ draft: target.readDraft()! });
      return { kept: take, restore: () => ({ target, draft: target.readDraft()! }) };
    });
    session.resumeTakes(waiting);
    expect(prepare).not.toHaveBeenCalled();
    // Meanwhile the first one is in sight, where it can be given up.
    expect(session.getSnapshot()).toMatchObject({
      ownerKey: "thread-a",
      state: { recordingKept: true },
    });
    available = true;
    session.resumeTakes();
    await vi.waitFor(() => expect(kept[1]!.delivered).toHaveBeenCalledOnce());
    expect(spoken).toEqual(["file:///kept-0.m4a", "file:///kept-1.m4a"]);
    expect(draft.text).toBe("Hello spoken2 spoken1 world");
    expect(recorder.record).not.toHaveBeenCalled();
    // The copy goes with its record, after the draft is saved.
    expect(deleteRecording).not.toHaveBeenCalledWith(expect.stringContaining("kept-"));
  });

  it("waits for a press when a take of an earlier run had another destination", async () => {
    let available = false;
    const { session, prepare } = createSession({
      canStart: () => available,
      readGrantId: () => "grant-2",
    });
    const { kept, keepTake } = keptTakes("grant-1");
    const { target } = helloDraft();
    const take = keepTake({ draft: target.readDraft()! });
    session.resumeTakes([{ kept: take, restore: () => ({ target, draft: target.readDraft()! }) }]);
    available = true;
    session.resumeTakes();
    expect(prepare).not.toHaveBeenCalled();
    await session.retry();
    expect(kept[0]!.delivered).toHaveBeenCalledOnce();
  });

  it("gives up only the discarded take when another one waits behind it", async () => {
    const { session, prepare } = createSession({ readGrantId: () => "grant-1" });
    prepare.mockResolvedValue({
      locale: "en-US",
      transcribe: (uri, options) =>
        uri.includes("kept-0")
          ? new Promise((_, reject) =>
              options?.signal?.addEventListener("abort", () => reject(refusal)),
            )
          : Promise.resolve("spoken"),
    });
    const { kept, keepTake } = keptTakes();
    const { draft, target } = helloDraft();
    session.resumeTakes(
      [1, 2].map(() => ({
        kept: keepTake({ draft: target.readDraft()! }),
        restore: () => ({ target, draft: target.readDraft()! }),
      })),
    );
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    session.cancel("thread-a");
    await vi.waitFor(() => expect(kept[1]!.delivered).toHaveBeenCalledOnce());
    expect(draft.text).toBe("Hello spoken world");
    expect(kept[0]!.forget).toHaveBeenCalledOnce();
    expect(kept[0]!.delivered).not.toHaveBeenCalled();
    expect(kept[1]!.forget).not.toHaveBeenCalled();
  });

  it("holds a take back for a press when the voice destination changes", async () => {
    let grantId = "grant-1";
    const { kept, keepTake } = keptTakes();
    const { session, prepare } = createSession({ keepTake, readGrantId: () => grantId });
    prepare.mockResolvedValue({ locale: "en-US", transcribe: () => Promise.reject(refusal) });
    const { draft, target } = helloDraft();
    await session.start(target);
    await session.controller.stop();
    prepare.mockClear();
    prepare.mockResolvedValue({ locale: "en-US", transcribe: async (uri) => uri });
    grantId = "grant-2";
    session.destinationChanged();
    await vi.waitFor(() => expect(session.controller.currentState.recordingKept).toBe(true));
    expect(session.getSnapshot().ownerKey).toBe("thread-a");
    expect(prepare).not.toHaveBeenCalled();
    expect(kept[0]!.forget).not.toHaveBeenCalled();
    await session.retry();
    expect(draft.text).toBe("Hello file:///kept-0.m4a world");
    expect(kept[0]!.delivered).toHaveBeenCalledOnce();
  });
});
