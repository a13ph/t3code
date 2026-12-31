import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import type { VoiceModeSource } from "./voiceModeStore";

/** Why a press cannot record now, or null. Only a choice never made leads to Voice settings. */
export function voiceModeBlock(
  input: {
    readonly destinationChosen: boolean;
    /** The user has not picked a destination, and that is known, not merely unread. */
    readonly offersSetup: boolean;
    readonly off: boolean;
    readonly rawAudio: boolean;
    readonly editorDisabled: boolean;
    readonly otherRecording: boolean;
    readonly modelMissing: boolean;
    /** The environment's own words for why it cannot transcribe. */
    readonly unsupported: string | null;
    readonly connected: boolean;
  },
  resolve: MessageResolver = mSource,
): Exclude<VoiceModeSource, { readonly kind: "ready" }> | null {
  const unavailable = (reason: string) => ({ kind: "unavailable" as const, reason });
  if (input.offersSetup) return { kind: "setup" };
  if (input.off)
    return unavailable(resolve(msg("Transcription is off. Turn it on in Voice settings.")));
  if (input.rawAudio)
    return unavailable(
      resolve(msg("Voice mode needs a transcript. Turn off raw audio in Voice settings.")),
    );
  if (input.editorDisabled)
    return unavailable(resolve(msg("This thread cannot take a message right now.")));
  if (input.otherRecording)
    return unavailable(resolve(msg("Another voice recording is already active.")));
  if (input.modelMissing)
    return unavailable(
      resolve(msg("The transcription model is not downloaded. Download it in Voice settings.")),
    );
  if (input.unsupported !== null) return unavailable(input.unsupported);
  if (!input.destinationChosen || !input.connected)
    return unavailable(
      resolve(msg("The transcription service is not connected yet. Try again in a moment.")),
    );
  return null;
}
