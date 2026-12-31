import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import * as Schema from "effect/Schema";
import {
  EnvironmentAuthInvalidError,
  EnvironmentOperationForbiddenError,
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";

/** Cancellation is cooperative: settle only after the underlying work has stopped. */
export type VoiceTranscriptionOptions = {
  readonly signal: AbortSignal;
};

export type VoiceStreamingSession = {
  readonly finish: (options: VoiceTranscriptionOptions) => Promise<string>;
};

export type PreparedVoiceTranscription = {
  readonly locale: string;
  /**
   * Runs alongside capture once recording starts. Resolves with the transcript when it
   * transcribed live, or null when `transcribe` still runs after the recording stops.
   * After a rejection the recording runs on and `transcribe` gets the whole take.
   */
  readonly start?: (uri: string, options: VoiceTranscriptionOptions) => Promise<string | null>;
  /** Set when a rejected `start` has also stopped the microphone, so the take ends there. */
  readonly liveFailureStopsRecording?: true;
  readonly transcribe: (uri: string, options: VoiceTranscriptionOptions) => Promise<string>;
  /**
   * Present when audio streams during capture; `finish` then replaces `transcribe`,
   * which is still used when `finish` fails and the recorder has a recording.
   */
  readonly streaming?: VoiceStreamingSession | undefined;
};

export type VoicePreparationOptions = VoiceTranscriptionOptions & {
  /** The recording exists already, so no audio will flow and only `transcribe` is used. */
  readonly recorded?: true;
};

export type VoiceTranscriber = {
  readonly prepare: (options: VoicePreparationOptions) => Promise<PreparedVoiceTranscription>;
};

const VoiceTranscriptionErrorCode = Schema.Literals([
  "unavailable",
  "unsupported-locale",
  "preparation-failed",
  "transcription-failed",
  "cancelled",
]);
export type VoiceTranscriptionErrorCode = typeof VoiceTranscriptionErrorCode.Type;

export class VoiceTranscriptionError extends Schema.TaggedError<VoiceTranscriptionError>()(
  "VoiceTranscriptionError",
  {
    code: VoiceTranscriptionErrorCode,
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    /** False when sending the same recording again cannot help. Unset follows `code`. */
    retryable: Schema.optionalKey(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const isUndeclaredStatusError = Schema.is(RemoteEnvironmentAuthUndeclaredStatusError);
const isDeniedError = Schema.is(
  Schema.Union([
    EnvironmentAuthInvalidError,
    EnvironmentOperationForbiddenError,
    EnvironmentScopeRequiredError,
  ]),
);
/** Timeout, too early and too many requests: the 4xx answers that ask for a later attempt. */
const PASSING_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

/** The environment refused the recording or this client: sending it again is no use. */
export function isSpeechRefusedError(error: unknown): boolean {
  if (isEnvironmentRequestInvalidError(error)) return error.reason !== "speech_busy";
  if (isUndeclaredStatusError(error))
    return error.status >= 400 && error.status < 500 && !PASSING_CLIENT_STATUSES.has(error.status);
  return isDeniedError(error);
}

/** A failure that may pass by itself: a dropped connection, a busy or still loading model. */
export function isRetryableTranscriptionError(error: unknown): boolean {
  if (!isVoiceTranscriptionError(error)) return !isSpeechRefusedError(error);
  return (
    error.retryable ??
    (error.code === "transcription-failed" || error.code === "preparation-failed")
  );
}

export function throwIfVoiceTranscriptionAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new VoiceTranscriptionError({
      code: "cancelled",
      ...translatableMessage(msg("Voice transcription was cancelled.")),
    });
  }
}
