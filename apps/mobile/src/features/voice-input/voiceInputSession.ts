import {
  VoiceInputController,
  voiceInputBlocksSubmission,
  voiceInputHoldsMicrophone,
  voiceRetryReleasesSend,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceRecordingHandler,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";

import { setComposerDictating } from "../../state/composer-busy";
import type { KeptVoiceTake, PendingVoiceTake } from "./pendingTakeStorage";
import { normalizeVoiceInputDecibels, VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { resolvePendingDictationSend } from "./voiceInputPresentation";

const VOICE_METERING_INTERVAL_MS = 80;
const NO_SPEECH_NOTE_MS = 2_500;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly label?: string;
  /** Brings the draft being dictated into back on screen. */
  readonly open?: () => void;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  /** Editable drafts can change text during dictation, but a reset still invalidates the recording. */
  readonly readResetGeneration?: (() => number) | undefined;
  readonly commitDraft: VoiceInputControllerDependencies["commitDraft"];
  readonly recordingHandler?: VoiceRecordingHandler | null;
  /** Set for a stored draft, whose takes are kept until their text is in it. */
  readonly place?: Pick<PendingVoiceTake, "thread"> | undefined;
};

/** What the session needs of a kept take. */
type HeldTake = Pick<KeptVoiceTake, "uri"> & {
  readonly take: Pick<PendingVoiceTake, "grantId" | "draft">;
  readonly delivered: () => void;
  readonly forget: () => void;
};

/** A kept take that no recording works on. `restore` finds its draft when its turn comes. */
export type WaitingVoiceTake<Kept = KeptVoiceTake> = {
  readonly kept: Kept;
  readonly restore: () => {
    readonly target: VoiceInputTarget;
    readonly draft: PendingVoiceTake["draft"];
  };
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly focusedOwners: ReadonlySet<string>;
  /** The owner waiting for a transcript or recording before sending. */
  readonly pendingSendOwnerKey: string | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly rawAudio: boolean;
};

export type VoiceRecordingSample = {
  readonly durationMillis: number;
  readonly metering: number | undefined;
};

export type VoiceInputSessionDependencies = Omit<
  VoiceInputControllerDependencies,
  | "readDraft"
  | "waitForDraft"
  | "commitDraft"
  | "onDraftCommitted"
  | "onStateChange"
  | "getRecordingHandler"
  | "canStart"
  | "onTakeCaptured"
> & {
  /** Stores a finished recording before it is sent. */
  readonly keepTake?: (
    take: Pick<PendingVoiceTake, "draftKey" | "label" | "draft" | "thread"> & {
      readonly uri: string;
    },
  ) => HeldTake | null;
  /** The destination a take would be sent to now; null is this device. */
  readonly readGrantId?: () => string | null;
  readonly canStart: (rawAudio: boolean) => boolean;
  /** Reads the live recorder, or null when it is not capturing. */
  readonly sampleRecording: () => VoiceRecordingSample | null;
  /** Levels change every metering tick, so they bypass React state. */
  readonly publishAudioLevels: (levels: ReadonlyArray<number>) => void;
  /** Holds the screen awake while recording; returns the release. */
  readonly keepAwake: () => () => void;
};

export function createVoiceInputTarget(
  ownerKey: string,
  readText: () => string | null,
  commitDraft: VoiceInputTarget["commitDraft"],
  selection: VoiceDraftSnapshot["selection"] | (() => VoiceDraftSnapshot["selection"]),
): VoiceInputTarget {
  return {
    ownerKey,
    readDraft: () => {
      const text = readText();
      if (text === null) return null;
      return {
        ownerKey,
        text,
        selection: typeof selection === "function" ? selection() : selection,
      };
    },
    commitDraft,
  };
}

/**
 * The app's single voice input: it owns the controller, the recording-only
 * side effects (keep-awake, metering) and publishes what the UI renders.
 */
export class VoiceInputSession {
  readonly controller: VoiceInputController;
  private readonly dependencies: VoiceInputSessionDependencies;
  private target: VoiceInputTarget | null = null;
  private nextTranscriptId = 0;
  private transcript: {
    id: number;
    text: string;
    rebase: NonNullable<Parameters<VoiceInputTarget["commitDraft"]>[2]>;
  } | null = null;
  private startRevision: string | number | null = null;
  private pendingSend: {
    readonly ownerKey: string;
    readonly send: () => void;
    committed: boolean;
  } | null = null;
  private snapshot: VoiceInputSnapshot = {
    state: IDLE_STATE,
    ownerKey: null,
    label: null,
    elapsedSeconds: 0,
    focusedOwners: new Set(),
    pendingSendOwnerKey: null,
    draftHadText: false,
    rawAudio: false,
  };
  private readonly listeners = new Set<() => void>();
  private audioLevels = SILENT_LEVELS;
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** By recording, since one can still be cleaned up after the next has started. */
  private readonly held = new Map<string, HeldTake>();
  private takeUri: string | null = null;
  /** The take in sight goes on by itself once voice input is available. */
  private awaitsVoiceInput = false;
  private waiting: ReadonlyArray<WaitingVoiceTake<HeldTake>> = [];
  /** Copies that are removed with their record, once the draft is saved. */
  private readonly keptUris = new Set<string>();

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    this.controller = new VoiceInputController({
      ...dependencies,
      canStart: () => dependencies.canStart(this.snapshot.rawAudio),
      getRecordingHandler: () => this.target?.recordingHandler ?? null,
      onStateChange: (state) => this.handleStateChange(state),
      waitForDraft: (signal) => this.target?.waitForDraft?.(signal),
      readDraft: () => {
        const draft = this.target?.readDraft() ?? null;
        const revision = this.target?.readResetGeneration?.() ?? draft?.text;
        return revision === this.startRevision ? draft : null;
      },
      commitDraft: (text, selection, rebase) => {
        // Native events can outlive the hook that started the recording, including after navigation.
        if (rebase && this.target?.readResetGeneration) {
          this.transcript = { id: ++this.nextTranscriptId, text, rebase };
        }
        this.target?.commitDraft(text, selection, rebase);
        this.releaseTake(this.takeUri)?.delivered();
      },
      deleteRecording: (uri) => {
        // A session that ends leaves its take to the next start of the app.
        if (!this.disposed) this.releaseTake(uri)?.forget();
        if (!this.keptUris.has(uri)) dependencies.deleteRecording(uri);
      },
      onTakeCaptured: ({ uri, draft: { text, selection } }) => {
        const { target } = this;
        this.takeUri = uri;
        if (!target?.place || !dependencies.keepTake) return;
        const kept = dependencies.keepTake({
          uri,
          draftKey: target.ownerKey,
          label: target.label ?? "",
          thread: target.place.thread,
          draft: { text, selection },
        });
        if (kept) this.held.set(uri, kept);
      },
      onDraftCommitted: () => {
        if (this.pendingSend?.ownerKey === this.ownerKey) this.pendingSend.committed = true;
      },
    });
  }

  dictationEditFor(ownerKey: string | null) {
    const current = () =>
      ownerKey !== null &&
      this.ownerKey === ownerKey &&
      this.target?.readResetGeneration?.() === this.startRevision
        ? this.transcript
        : null;
    return {
      idFor: (value: string) => {
        const pending = current();
        return pending?.text === value ? pending.id : undefined;
      },
      rebase: (event: {
        value: string;
        selection: VoiceDraftSnapshot["selection"];
        dictationId?: number;
      }) => {
        const pending = current();
        if (!pending || !ownerKey) return;
        if (
          event.dictationId === undefined ||
          event.dictationId === pending.id ||
          pending.text !== this.target?.readDraft()?.text
        ) {
          this.transcript = null;
          return;
        }
        const result = pending.rebase(
          { ownerKey, text: event.value, selection: event.selection },
          "text" in event ? "paste" : undefined,
        );
        if (result.kind !== "commit") return;
        pending.text = result.text;
        return { value: result.text, selection: result.selection };
      },
    };
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  get label(): string | null {
    return this.target?.label ?? null;
  }

  openDraft(): void {
    this.target?.open?.();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    // A draft the user left never sends on its own; its transcript still lands in it.
    const dropsSend = !focused && this.pendingSend?.ownerKey === ownerKey;
    if (dropsSend) this.pendingSend = null;
    if (this.snapshot.focusedOwners.has(ownerKey) === focused && !dropsSend) return;
    const focusedOwners = new Set(this.snapshot.focusedOwners);
    if (focused) focusedOwners.add(ownerKey);
    else focusedOwners.delete(ownerKey);
    this.publish({
      ...this.snapshot,
      focusedOwners,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
  }

  cancel(ownerKey: string | null): void {
    if (ownerKey !== null && this.ownerKey === ownerKey) this.controller.cancel();
  }

  // The first visible note starts the deadline. Moving between the composer and pill
  // must not restart it or announce the same result twice.
  showSilenceNote(): boolean {
    const { state } = this.snapshot;
    if (state.errorCode !== "no-speech" || this.silenceTimer !== undefined) return false;
    this.silenceTimer = setTimeout(() => {
      if (this.snapshot.state === state) this.controller.cancel();
    }, NO_SPEECH_NOTE_MS);
    return true;
  }

  retry(): Promise<void> {
    // A fresh recording needs the composer's current model and attachment limits.
    if (!this.target || this.target.recordingHandler || this.snapshot.state.phase !== "error")
      return Promise.resolve();
    return this.start(this.target);
  }

  /** Finish recording and send once the audio or transcript is in the owner's draft. */
  queueSend(ownerKey: string, send: () => void): boolean {
    const phase = this.controller.currentState.phase;
    if (
      this.ownerKey !== ownerKey ||
      this.pendingSend !== null ||
      (phase !== "recording" && phase !== "transcribing" && phase !== "post-processing")
    ) {
      return false;
    }
    this.pendingSend = { ownerKey, send, committed: false };
    this.publish({ ...this.snapshot, pendingSendOwnerKey: ownerKey });
    if (phase === "recording") void this.controller.stop();
    return true;
  }

  start(target: VoiceInputTarget): Promise<void> {
    const { currentState } = this.controller;
    // A kept take is transcribed again, also after raw audio was switched on.
    if (currentState.recordingKept && this.ownerKey === target.ownerKey) {
      target = { ...target, recordingHandler: null };
    }
    const rawAudio = Boolean(target.recordingHandler);
    if (!this.dependencies.canStart(rawAudio)) return Promise.resolve();
    if (voiceInputBlocksSubmission(currentState)) return Promise.resolve();
    if (voiceInputHoldsMicrophone(currentState) && this.ownerKey !== target.ownerKey)
      return Promise.resolve();
    this.pendingSend = null;
    this.transcript = null;
    this.target = target;
    const draft = target.readDraft();
    this.startRevision = target.readResetGeneration?.() ?? draft?.text ?? null;
    this.publish({
      ...this.snapshot,
      rawAudio,
      draftHadText: (draft?.text.trim().length ?? 0) > 0,
    });
    return this.controller.start();
  }

  /** Sends takes of an earlier run one after another, whenever the microphone is free. */
  resumeTakes(added: ReadonlyArray<WaitingVoiceTake<HeldTake>> = []): void {
    this.waiting = [...this.waiting, ...added];
    if (this.disposed) return;
    const available = this.dependencies.canStart(false);
    if (this.awaitsVoiceInput && available) return void this.retry();
    if (this.controller.currentState.phase !== "idle") return;
    const [next, ...others] = this.waiting;
    if (!next) return;
    this.waiting = others;
    const { kept } = next;
    const { target, draft } = next.restore();
    this.held.set(kept.uri, kept);
    this.takeUri = kept.uri;
    this.keptUris.add(kept.uri);
    this.pendingSend = null;
    this.transcript = null;
    this.target = { ...target, recordingHandler: null };
    this.startRevision = target.readResetGeneration?.() ?? target.readDraft()?.text ?? null;
    this.publish({
      ...this.snapshot,
      rawAudio: false,
      draftHadText: draft.text.trim().length > 0,
    });
    // The person chose another destination since, which has to be a choice for this take too.
    const chosenSince = kept.take.grantId !== (this.dependencies.readGrantId?.() ?? null);
    void this.controller.resume(
      { uri: kept.uri, draft: { ownerKey: target.ownerKey, ...draft } },
      { confirm: chosenSince || !available },
    );
    this.awaitsVoiceInput = !chosenSince && !available;
  }

  /** Nothing goes on to the new destination by itself: a kept take then waits for a press. */
  destinationChanged(): void {
    if (this.snapshot.rawAudio) return;
    const { target } = this;
    const kept = this.releaseTake(this.takeUri);
    this.controller.cancel();
    if (!kept || !target) return;
    this.waiting = [{ kept, restore: () => ({ target, draft: kept.take.draft }) }, ...this.waiting];
    this.resumeTakes();
  }

  private releaseTake(uri: string | null): HeldTake | undefined {
    if (uri === null) return undefined;
    const kept = this.held.get(uri);
    this.held.delete(uri);
    return kept;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.silenceTimer);
    this.pendingSend = null;
    this.controller.dispose();
    this.stopRecordingActivity();
    this.listeners.clear();
  }

  private handleStateChange(state: VoiceInputState): void {
    setComposerDictating(voiceInputBlocksSubmission(state));
    if (this.silenceTimer !== undefined && this.snapshot.state !== state) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = undefined;
    }
    if (state.phase !== "error") this.awaitsVoiceInput = false;
    const previousPhase = this.snapshot.state.phase;
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        if (this.audioLevels.some((level) => level !== 0)) this.setAudioLevels(SILENT_LEVELS);
        elapsedSeconds = 0;
      }
    }
    const pendingSend = this.pendingSend;
    const sendStep = !pendingSend
      ? null
      : voiceRetryReleasesSend(state)
        ? "clear"
        : resolvePendingDictationSend({
            phase: state.phase,
            committed: pendingSend.committed,
            sameOwner: pendingSend.ownerKey === this.ownerKey,
          });
    if (sendStep === "send" || sendStep === "clear") this.pendingSend = null;
    if (state.phase === "idle" && this.target?.recordingHandler) this.target = null;
    this.publish({
      ...this.snapshot,
      state,
      rawAudio: Boolean(this.target?.recordingHandler),
      ownerKey: this.ownerKey,
      label: this.label,
      elapsedSeconds,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
    if (sendStep === "send") pendingSend?.send();
    // Once the operation that ends here has cleaned up after itself.
    if (state.phase === "idle" && this.waiting.length > 0) queueMicrotask(() => this.resumeTakes());
    if (state.phase === "recording" && previousPhase !== "recording") {
      this.startRecordingActivity();
    }
  }

  private startRecordingActivity(): void {
    this.releaseKeepAwake = this.dependencies.keepAwake();
    this.sampleRecording();
    this.meteringInterval = setInterval(() => this.sampleRecording(), VOICE_METERING_INTERVAL_MS);
  }

  private stopRecordingActivity(): void {
    if (this.meteringInterval !== null) clearInterval(this.meteringInterval);
    this.meteringInterval = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
  }

  private sampleRecording(): void {
    if (this.controller.currentState.phase !== "recording") return;
    const sample = this.dependencies.sampleRecording();
    if (!sample) return;

    const level = normalizeVoiceInputDecibels(sample.metering);
    if (level !== 0 || this.audioLevels.some((sample) => sample !== 0)) {
      this.setAudioLevels([...this.audioLevels.slice(1), level]);
    }

    const elapsedSeconds = Math.max(0, Math.floor(sample.durationMillis / 1_000));
    if (elapsedSeconds !== this.snapshot.elapsedSeconds) {
      this.publish({ ...this.snapshot, elapsedSeconds });
    }
  }

  private setAudioLevels(levels: ReadonlyArray<number>): void {
    this.audioLevels = levels;
    this.dependencies.publishAudioLevels(levels);
  }

  private publish(snapshot: VoiceInputSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}
