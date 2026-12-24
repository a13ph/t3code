import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resetVoiceInputGlobalsForTests,
  VoiceInputController,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputState,
} from "./controller.ts";
import { EnvironmentRequestInvalidError, EnvironmentScopeRequiredError } from "@t3tools/contracts";
import { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
import {
  isRetryableTranscriptionError,
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
} from "./transcription.ts";

const TAKE = "file:///take.wav";

const failed = (message: string, retryable?: boolean) =>
  new VoiceTranscriptionError({
    code: "transcription-failed",
    message,
    ...(retryable === undefined ? {} : { retryable }),
  });

function setup(
  transcription: Partial<PreparedVoiceTranscription>,
  overrides: Partial<VoiceInputControllerDependencies> = {},
) {
  let draft: VoiceDraftSnapshot = {
    ownerKey: "environment:thread",
    text: "",
    selection: { start: 0, end: 0 },
  };
  const states: VoiceInputState[] = [];
  const deleted: string[] = [];
  const recorder = {
    uri: TAKE as string | null,
    prepareToRecordAsync: vi.fn(async () => undefined),
    record: vi.fn(),
    stop: vi.fn(async () => undefined),
  };
  const controller = new VoiceInputController({
    recorder,
    getTranscriber: () => ({
      prepare: async () => ({ locale: "en-US", transcribe: async () => "text", ...transcription }),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => undefined,
    releaseRecording: async () => undefined,
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => draft,
    commitDraft: (text, selection) => {
      draft = { ...draft, text, selection };
    },
    onStateChange: (state) => states.push(state),
    ...overrides,
  });
  return {
    controller,
    recorder,
    states,
    deleted,
    text: () => draft.text,
    setDraft: (next: Partial<VoiceDraftSnapshot>) => {
      draft = { ...draft, ...next };
    },
  };
}

/** Lets promise callbacks settle without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("a take whose transcription fails", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetVoiceInputGlobalsForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("keeps recording through a stream error, then transcribes the whole take", async () => {
    let failStream!: (error: unknown) => void;
    const transcribe = vi.fn(async () => "every word");
    const take = setup({
      start: () => new Promise((_resolve, reject) => (failStream = reject)),
      transcribe,
    });
    await take.controller.start();
    failStream(failed("Live transcription stopped responding."));
    await settle();
    expect(take.controller.currentState.phase).toBe("recording");
    expect(take.recorder.stop).not.toHaveBeenCalled();
    expect(take.deleted).toEqual([]);

    await take.controller.stop();
    expect(transcribe).toHaveBeenCalledWith(TAKE, { signal: expect.any(AbortSignal) });
    expect(take.text()).toBe("every word");
    expect(take.controller.currentState.phase).toBe("idle");
    expect(take.deleted).toEqual([TAKE]);
  });

  it("sends the recording again when the stream closes after stopping", async () => {
    const take = setup({
      streaming: {
        finish: async () => {
          throw failed("Live transcription was interrupted.");
        },
      },
      transcribe: async () => "every word",
    });
    await take.controller.start();
    await take.controller.stop();
    expect(take.text()).toBe("every word");
    expect(take.deleted).toEqual([TAKE]);
  });

  it("repeats a server error until the text arrives, with no press and no second recording", async () => {
    const transcribe = vi
      .fn<PreparedVoiceTranscription["transcribe"]>()
      .mockRejectedValueOnce(new Error("500"))
      .mockRejectedValueOnce(failed("Speech service failed."))
      .mockResolvedValueOnce("every word");
    const take = setup({ transcribe });
    await take.controller.start();
    const stopped = take.controller.stop();
    await settle();
    expect(take.controller.currentState).toMatchObject({
      phase: "transcribing",
      error: null,
      retrying: { message: "Could not transcribe this recording." },
    });
    expect(take.deleted).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(take.controller.currentState.retrying?.message).toBe("Speech service failed.");
    await vi.advanceTimersByTimeAsync(2_000);
    await stopped;
    expect(transcribe.mock.calls.map(([uri]) => uri)).toEqual([TAKE, TAKE, TAKE]);
    expect(take.recorder.record).toHaveBeenCalledOnce();
    expect(take.states.some((state) => state.phase === "error")).toBe(false);
    expect(take.text()).toBe("every word");
    expect(take.deleted).toEqual([TAKE]);
  });

  it("outlasts a model that takes minutes to load", async () => {
    let loaded = false;
    const transcribe = vi.fn(async () => {
      if (!loaded) throw failed("Live transcription stopped responding.");
      return "every word";
    });
    const take = setup({ start: transcribe, transcribe });
    await take.controller.start();
    const stopped = take.controller.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(take.controller.currentState.phase).toBe("transcribing");
    expect(take.deleted).toEqual([]);
    // Waits grow to 5 minutes and stay there, so a long outage is not hammered.
    expect(transcribe.mock.calls.length).toBeLessThan(13);

    loaded = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await stopped;
    expect(take.text()).toBe("every word");
  });

  it("stops retrying and deletes the take when it is cancelled", async () => {
    const transcribe = vi.fn(async () => {
      throw failed("Speech service failed.");
    });
    const take = setup({ transcribe });
    await take.controller.start();
    const stopped = take.controller.stop();
    await settle();
    take.controller.cancel();
    await stopped;
    expect(take.controller.currentState.phase).toBe("idle");
    expect(take.deleted).toEqual([TAKE]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transcribe).toHaveBeenCalledOnce();
  });

  it("keeps the audio of a permanent failure for one press", async () => {
    const transcribe = vi
      .fn<PreparedVoiceTranscription["transcribe"]>()
      .mockRejectedValueOnce(failed("No speech model is installed.", false))
      .mockResolvedValueOnce("every word");
    const take = setup({ transcribe });
    await take.controller.start();
    await take.controller.stop();
    expect(take.controller.currentState).toMatchObject({
      phase: "error",
      error: "No speech model is installed.",
      errorAction: "retry",
      errorCode: "transcription-failed",
    });
    expect(take.deleted).toEqual([]);

    await take.controller.start();
    expect(take.recorder.record).toHaveBeenCalledOnce();
    expect(take.text()).toBe("every word");
    expect(take.deleted).toEqual([TAKE]);
  });

  it("keeps the audio when the draft it was meant for is gone", async () => {
    const take = setup({ transcribe: async () => "every word" });
    await take.controller.start();
    take.setDraft({ ownerKey: "environment:other" });
    await take.controller.stop();
    expect(take.controller.currentState.errorCode).toBe("draft-changed");
    expect(take.deleted).toEqual([]);
    take.setDraft({ ownerKey: "environment:thread" });
    await take.controller.start();
    expect(take.recorder.record).toHaveBeenCalledOnce();
    expect(take.text()).toBe("every word");
  });

  it("transcribes what an interrupted recording captured, then reports the interruption", async () => {
    const take = setup({ transcribe: async () => "words so far" });
    await take.controller.start();
    await take.controller.handleRecorderStatus({
      isFinished: true,
      hasError: true,
      error: "Audio route changed",
      url: TAKE,
    });
    expect(take.text()).toBe("words so far");
    expect(take.controller.currentState).toMatchObject({
      phase: "error",
      error: "Audio route changed",
    });
    expect(take.deleted).toEqual([TAKE]);
  });

  it("transcribes a take whose microphone fails to stop cleanly", async () => {
    const take = setup({ transcribe: async () => "every word" });
    await take.controller.start();
    take.recorder.stop.mockRejectedValue(new Error("already released"));
    await take.controller.stop();
    expect(take.text()).toBe("every word");
  });

  it("sends a waiting take at once when its destination reconnects", async () => {
    let online = false;
    const transcribe = vi.fn(async () => {
      if (!online) throw failed("Environment offline");
      return "every word";
    });
    const take = setup({ transcribe });
    await take.controller.start();
    const stopped = take.controller.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    online = true;
    take.controller.connectionChanged();
    await settle();
    await stopped;
    expect(take.text()).toBe("every word");
  });

  it("ends an attempt that a reconnect left behind and sends the take again", async () => {
    const transcribe = vi
      .fn<PreparedVoiceTranscription["transcribe"]>()
      .mockImplementationOnce(
        (_uri, { signal }) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      )
      .mockResolvedValueOnce("every word");
    const take = setup({ transcribe });
    await take.controller.start();
    const stopped = take.controller.stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    take.controller.connectionChanged();
    await vi.advanceTimersByTimeAsync(30_000);
    // It may still answer over a request of its own.
    expect(transcribe).toHaveBeenCalledOnce();
    take.controller.connectionChanged();
    await vi.advanceTimersByTimeAsync(31_000);
    await stopped;
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(take.text()).toBe("every word");
  });

  it("transcribes a kept take when raw audio was switched on since", async () => {
    let attach: ReturnType<NonNullable<VoiceInputControllerDependencies["getRecordingHandler"]>> =
      null;
    const take = setup(
      {
        transcribe: vi
          .fn<PreparedVoiceTranscription["transcribe"]>()
          .mockRejectedValueOnce(failed("No model.", false))
          .mockResolvedValueOnce("every word"),
      },
      { getRecordingHandler: () => attach },
    );
    await take.controller.start();
    await take.controller.stop();
    expect(take.controller.currentState.recordingKept).toBe(true);
    const attached = vi.fn(async () => undefined);
    attach = attached;
    await take.controller.start();
    expect(take.text()).toBe("every word");
    expect(attached).not.toHaveBeenCalled();
    expect(take.recorder.record).toHaveBeenCalledOnce();
    expect(take.deleted).toEqual([TAKE]);
  });

  it("does not offer a take again once its text is in the draft", async () => {
    const take = setup(
      { transcribe: async () => "every word" },
      {
        onDraftCommitted: () => {
          throw new Error("The queued message could not be sent.");
        },
      },
    );
    await take.controller.start();
    await take.controller.stop();
    expect(take.text()).toBe("every word");
    expect(take.controller.currentState.phase).toBe("error");
    expect(take.controller.currentState.recordingKept).toBeUndefined();
    expect(take.deleted).toEqual([TAKE]);
  });

  it("shows a kept take again when its retry is cancelled before it starts", async () => {
    const released = Promise.withResolvers<undefined>();
    const take = setup(
      { transcribe: vi.fn().mockRejectedValueOnce(failed("No model.", false)) },
      { releaseRecording: async () => Promise.reject(new Error("still in use")) },
    );
    await take.controller.start();
    take.recorder.stop.mockResolvedValueOnce(undefined).mockReturnValueOnce(released.promise);
    const stopped = take.controller.stop();
    await settle();
    expect(take.controller.currentState.phase).toBe("error");
    const retry = take.controller.start();
    expect(take.controller.currentState.phase).toBe("preparing");
    take.controller.cancel();
    expect(take.controller.currentState).toMatchObject({ phase: "error", recordingKept: true });
    released.resolve(undefined);
    await Promise.all([stopped, retry]);
    expect(take.deleted).toEqual([]);
    take.controller.cancel();
    expect(take.controller.currentState.phase).toBe("idle");
    expect(take.deleted).toEqual([TAKE]);
  });

  it("finishes the take when its failed live transcription has stopped the microphone", async () => {
    let failStream!: (error: unknown) => void;
    const take = setup({
      liveFailureStopsRecording: true,
      start: () => new Promise((_resolve, reject) => (failStream = reject)),
      transcribe: async () => "words so far",
    });
    await take.controller.start();
    failStream(failed("On-device speech is busy."));
    await settle();
    expect(take.text()).toBe("words so far");
    expect(take.controller.currentState).toMatchObject({
      phase: "error",
      errorCode: "interrupted",
    });
  });

  it("repeats only failures that waiting can fix", () => {
    const status = (code: number) =>
      new RemoteEnvironmentAuthUndeclaredStatusError({ requestUrl: "https://host", status: code });
    const invalid = (reason: "speech_busy" | "invalid_audio") =>
      new EnvironmentRequestInvalidError({ code: "invalid_request", reason, traceId: "trace" });
    expect(
      [new Error("reset"), status(502), status(429), invalid("speech_busy")].map(
        isRetryableTranscriptionError,
      ),
    ).toEqual([true, true, true, true]);
    expect(
      [
        status(413),
        invalid("invalid_audio"),
        new EnvironmentScopeRequiredError({
          code: "insufficient_scope",
          requiredScope: "orchestration:operate",
          traceId: "trace",
        }),
      ].map(isRetryableTranscriptionError),
    ).toEqual([false, false, false]);
  });
});
