import { describe, expect, it, vi } from "@effect/vitest";
import type { SpeechUpload } from "@t3tools/shared/speech";

import { createEnvironmentTranscriber } from "./environmentTranscriber.ts";

describe("createEnvironmentTranscriber", () => {
  it("uploads the decoded 16-bit signed PCM as recorded", async () => {
    const s16le = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
    let uploaded: SpeechUpload | null = null;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "en",
      decode: async () => s16le,
      upload: async (pcm) => {
        uploaded = pcm;
        return "hello world";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    const text = await prepared.transcribe("/tmp/test.m4a", { signal });
    expect(text).toBe("hello world");
    expect(prepared.locale).toBe("en");
    expect(uploaded).toEqual({ s16le });
  });

  it("cancels cleanly if transcription choice changes before upload", async () => {
    let allowed = true;
    let uploadCalls = 0;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => allowed,
      prepare: async () => "auto",
      decode: async () => {
        allowed = false;
        return new Uint8Array(new Int16Array([100, 200]).buffer);
      },
      upload: async () => {
        uploadCalls += 1;
        return "should not run";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(uploadCalls).toBe(0);
  });

  it("rejects empty or odd-length PCM buffers", async () => {
    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "auto",
      decode: async () => new Uint8Array([1, 2, 3]),
      upload: async () => "unused",
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toThrow(
      "This recording couldn’t be read",
    );
  });
});

it("prepares again when the first preparation failed", async () => {
  const upload = vi.fn(async () => "hello");
  const prepare = vi
    .fn<(signal: AbortSignal) => Promise<string>>()
    .mockRejectedValueOnce(new Error("Connection reset"))
    .mockRejectedValueOnce(new Error("Connection refused"))
    .mockResolvedValue("en");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare,
    decode: async () => new Uint8Array([0, 128]),
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const attempt = () => recording.transcribe("file:///voice.wav", options);
  await expect(attempt()).rejects.toThrow("Connection refused");
  await expect(attempt()).resolves.toBe("hello");
  expect(recording.locale).toBe("en");
  await expect(attempt()).resolves.toBe("hello");
  expect(prepare).toHaveBeenCalledTimes(3);
});

it.each([
  ["empty", async () => new Uint8Array()],
  [
    "damaged",
    async () => {
      throw new Error("Unsupported format");
    },
  ],
] as const)("does not ask to send an %s recording again by itself", async (_, decode) => {
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: async () => "en",
    decode,
    upload: async () => "hello",
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  await expect(recording.transcribe("file:///voice.wav", options)).rejects.toMatchObject({
    code: "transcription-failed",
    retryable: false,
  });
});
