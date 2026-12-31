# Voice input

Dictate into the composer, citation comments, diff/file annotations, PR comments, and desktop browser annotations. Transcripts land in your draft for review—nothing is sent to an agent until you submit.

## Send a recording

Turn on **Settings → Voice → Raw audio** on this device to record a message for a model that accepts audio. Press **Send** while recording to stop and send in one step. To review the recording first, press **Stop**. You can remove it or keep typing. When you send, your text and recording go together in one message. The recording skips transcription and transcript cleanup. Once sent, it stays in the thread for playback.

Dictation is the default. It still applies to other editors and models that don’t advertise audio support. You can also attach an existing `.wav` or `.m4a` file.

- With a ChatGPT sharing connection, Codex uses dictation even when **Raw audio** is on. With a Codex CLI connection, you can send recordings to models that support audio.
- [Antigravity](./providers-antigravity.md#skills-and-attachments) supports WAV and other audio formats up to 20 MiB per file.
- [ACP Registry and local ACP agents](./providers-acp.md) that advertise audio prompts receive up to 10 MiB of WAV audio per message. If FFmpeg is available on the host, T3 Code can convert AAC recordings in M4A files to WAV within that limit. Other files remain available by path.

## Choose where audio goes

These destinations apply to dictation. With **Raw audio**, the recording can upload to the thread’s environment as soon as it’s attached. The agent receives it when you send the message.

- **Web and desktop**: When T3 Code runs on the computer you are using (the desktop app, or a browser on `localhost`), the first microphone press picks that computer, downloads its speech model once, and keeps your audio there. Anywhere else, dictation waits until you choose a destination in **Settings → Voice → Transcribe with**, which is also where you change it:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter, ElevenLabs)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. For OpenRouter you can choose **Sign in with OpenRouter** instead of pasting a key. Dictation starts on a default OpenRouter model; each user can pick another from its live STT catalog in **Settings → Voice**, and T3 Code requests zero data retention.
- **Mobile (iOS and Android)**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment or cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep T3 Code open while dictating on Android.

When a client sends an M4A recording for local transcription, the host needs FFmpeg on its PATH to decode it. Cloud dictation can forward M4A without FFmpeg.

## Where settings live

To hide the microphone and disable the shortcut, open **Settings → Voice**. On web and desktop, set **Transcribe with** to **Off** and turn off **Raw audio**. If you leave **Raw audio** on, you can still record for supported models. On mobile, turning off **Enable dictation** disables both modes. Read aloud stays available.

**Settings → Voice** shows what most people change: **Transcribe with**, the model in use (with a **Download** button if it isn't on disk yet), **Language**, **Your dictionary**, **Clean up transcripts**, and **Raw audio** (off by default). Everything else is under **Advanced**: Microphone, Recognition, Models, the project dictionary, and cleanup options. Settings search opens **Advanced** for you.

## Set up a local transcription model

The **Model** line downloads the selected model. To pick another, open **Advanced → Models**, filter by language, download a model, and select **Use model** (reuses matching files from Handy or the Hugging Face cache, or link an existing file via **Use existing**—Core ML/ONNX/MLX builds aren't supported).

- **Advanced → Recognition**: Configure GPU/CPU (**Auto** falls back to CPU once on GPU error), idle unload timeout, and **Streaming transcription** (transcribes while you record so the text is ready sooner; turn it off if your machine falls behind).
- **Unload now** in **Advanced → Recognition** (on mobile, **Settings → Voice → Advanced → Model memory**) frees the loaded model from memory while the engine is idle. The model stays downloaded and selected. Hovering over or focusing the microphone, or returning to a mobile composer, can load it again before you record. Choose **Immediately** to skip automatic preloading.

## Dictate and shortcuts

- You can keep typing, paste text, or mention files in the chat composer while you dictate. Cancelling dictation keeps your edits.
- Press the microphone button or `mod+shift+d` to start (`Esc` discards; max recording length: **5 minutes**). While you record, the microphone becomes **Stop**: press it or the shortcut again to put the transcript in your draft without sending.
- Configure tap vs. hold behavior in **Settings → Voice → Advanced → Dictation shortcut** (**Auto**, **Hold**, or **Toggle**), or remap the chord in [Keybindings](./keybindings.md).
- If transcription fails, the recording is kept and sent again by itself until its text arrives, for example while the connection is down or a model is still loading. The composer shows **Retrying…** meanwhile; **Discard recording** gives it up. A Send you pressed is held for the first few retries, then given back so you can edit the draft; the text still lands in it. A problem that waiting cannot fix, such as a missing API key, shows **Retry transcription** once you stop, and the recording waits for you. Until it is transcribed or discarded, the microphone in other drafts waits too.
- In a chat's composer, a stopped recording also survives closing, reloading or updating the app. It is stored on this device until its text is in the draft, and the next start sends it again. A **Send** you had pressed is not repeated: the text waits in the draft. If you chose another voice destination meanwhile, nothing goes there until you press **Retry transcription** (**Retry dictation** in the mobile app). In other editors, closing the app drops the recording.
- Pressing **Send** (or Save/Comment/Submit) while recording finishes transcription and submits automatically.

## Voice mode

On web and desktop, choose **Start voice mode** beside the microphone
or in the command palette. This arms only the open thread.
Choose a transcription destination in Voice settings first.
Use the regular microphone for **Raw audio**.

Hold **Hold to speak** with the pointer, or focus it and hold Space.
The dictation shortcut (`mod+shift+d`) also holds to speak while voice
mode is on. Wait for **Release to send**, then speak. Releasing sends
only the transcript. Your typed draft and its attachments stay in the
composer. Pauses do nothing. Pressing during playback stops it, and so
does dictating with the regular microphone.

A spoken message is sent like a typed one: it uses an armed `/clear`,
and a Claude thread that would be compacted first is compacted first.

Voice mode reads only the final answer to a voice message from this
window. It uses your Read Aloud settings, or the system voice when
Read Aloud is off. An approval or a question stops the voice, and the
answer is read once you have decided.
The microphone stays closed until the next press.
A dictation that failed and waits for **Retry transcription** holds the
microphone: retry or discard it before you hold to speak.

Once you let go, the words are sent when their transcript arrives, even
if you switch windows or it takes a while. They wait for **Send** or
**Discard** instead, and voice mode says why, when:

- you switch windows while still holding
- another turn starts, or an approval or a question arrives
- you leave the thread or end voice mode
- transcription takes five tries

If the thread is not connected when the transcript arrives, the words
go out by themselves once it is, unless one of these happens first.

If the connection drops before a message is confirmed, voice mode says
it may already have been sent. **Send** does not send it twice.

**Discard** also gives up a recording that is still being transcribed.
**End voice mode** or leaving the thread turns the mode off. A notice
then names the thread your unsent words wait in, and **Open** takes you
back to them. Reloading the tab keeps finished transcripts in session
storage when available. Open the thread and choose **Send** to retry
or **Discard** to clear the words. Closing the tab ends that storage.
Reloading before transcription finishes loses the recording.

## Improve recognition and cleanup

- **Language & translation**: Pick a language or **Auto** (plus **Translate to English** where supported).
- **Personal & project dictionaries**: Add custom terms and common misspelling aliases in **Settings → Voice** (device-level) or scoped to a project/environment under **Advanced → Dictionary** (up to 100 combined entries; project entries take priority).
- **Silence filtering & filler removal**: Skip silence (on by default) and strip hesitation words.
- **Transcript cleanup** (off by default): Sends the finished transcript and surrounding draft text (never audio) to your [text generation model](./text-generation.md) (or a dedicated **Cleanup model**) to fix punctuation, numbers, and spoken self-corrections (optionally using a custom **Correction cue** like "scratch that"). Press **Skip** during cleanup to insert raw text.

## Microphones and testing

- **Microphone priority**: Rank built-in, wired, Bluetooth, and CarPlay (iOS) devices—T3 Code uses the first connected device in the list. On web and desktop the list is in **Settings → Voice → Advanced → Microphone**; on mobile it is in **Settings → Voice**.
- **Test**: Use **Test microphone** (local 10-second loopback, no transcription) to verify input, and **Test model** to preview raw transcription without cleanup.
- Browser recording requires **HTTPS** or `localhost`—for plain-HTTP remote servers, use the desktop app.
