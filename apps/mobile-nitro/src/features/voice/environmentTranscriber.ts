import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechUpload } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { translatableMessage } from "@t3tools/client-runtime/errors";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

const unreadableRecording = (cause?: unknown) =>
  new VoiceTranscriptionError({
    code: "transcription-failed",
    retryable: false,
    ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
    cause,
  });

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly readM4a?: ((path: string) => Promise<Uint8Array>) | undefined;
  readonly decode: (path: string) => Promise<Uint8Array>;
  readonly upload: (pcm: SpeechUpload, signal: AbortSignal) => Promise<string>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        ...translatableMessage(msg("Your transcription choice changed.")),
      });
    }
  }
  return {
    async prepare({ signal }) {
      check(signal);
      let locale = "auto";
      const resolveLocale = async (signal: AbortSignal) => {
        const resolved = await input.prepare(signal);
        check(signal);
        locale = resolved;
      };
      let ready = resolveLocale(signal);
      void ready.catch(() => {});
      return {
        get locale() {
          return locale;
        },
        async start(_path, { signal: startSignal }) {
          await ready;
          check(startSignal);
          return null;
        },
        async transcribe(path, { signal: transcribeSignal }) {
          // The destination may have been away until now, so each attempt may prepare it.
          await ready.catch(() => {
            check(transcribeSignal);
            ready = resolveLocale(transcribeSignal);
            return ready;
          });
          check(transcribeSignal);
          const m4a = path.endsWith(".m4a") ? input.readM4a : undefined;
          const decoded = await (m4a ?? input.decode)(path).catch((cause: unknown) => {
            throw isVoiceTranscriptionError(cause) ? cause : unreadableRecording(cause);
          });
          check(transcribeSignal);
          if (!decoded.length || (!m4a && decoded.length % 2)) throw unreadableRecording();
          const text = await input.upload(
            m4a ? { m4a: decoded } : { s16le: decoded },
            transcribeSignal,
          );
          check(transcribeSignal);
          return text;
        },
      };
    },
  };
}
