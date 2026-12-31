import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const PendingVoiceTake = Schema.Struct({
  id: Schema.NonEmptyString,
  /** The copied recording's file name: the app's own folder can move with an update. */
  audio: Schema.NonEmptyString,
  savedAt: Schema.Number,
  draftKey: Schema.NonEmptyString,
  label: Schema.String,
  draft: Schema.Struct({
    text: Schema.String,
    selection: Schema.Struct({ start: Schema.Number, end: Schema.Number }),
  }),
  /** The destination the take was recorded for; null is this device. */
  grantId: Schema.NullOr(Schema.String),
  /** The thread the draft belongs to, or null for a new task. */
  thread: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  project: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId })),
});
export type PendingVoiceTake = typeof PendingVoiceTake.Type;

export type KeptVoiceTake = {
  readonly take: PendingVoiceTake;
  /** The app's own copy. It goes with the record, never on its own. */
  readonly uri: string;
  /** The text is in the draft; the take goes once `saveDraft` has stored that draft. */
  readonly delivered: (saveDraft: () => Promise<void>) => Promise<void>;
  /** The audio was given up. */
  readonly forget: () => void;
};

/** One flat folder that only the app itself clears. */
export type VoiceTakeFiles = {
  readonly list: () => ReadonlyArray<string>;
  readonly uri: (name: string) => string;
  readonly read: (name: string) => string;
  /** Leaves the whole file or none. */
  readonly write: (name: string, text: string) => void;
  /** Copies a recording in, from the cache folder that the system may empty. */
  readonly copy: (recording: string, name: string) => void;
  readonly remove: (name: string) => void;
};

/** How soon a draft that could not be stored is tried again. */
const SAVE_RETRY_MS = 60_000;

const recordJson = Schema.fromJsonString(PendingVoiceTake);
const decodeRecord = Schema.decodeUnknownSync(recordJson);
const encodeRecord = Schema.encodeSync(recordJson);

/**
 * Keeps a dictation from Stop until its text is in the draft, so that closing or updating the app
 * while it is sent or retried does not lose it.
 */
export function createVoiceTakeStorage(files: VoiceTakeFiles, newId: () => string) {
  const heldIds = new Set<string>();

  function remove(name: string): void {
    try {
      files.remove(name);
    } catch (error) {
      console.warn("[voice-input] could not remove a kept recording", error);
    }
  }

  function hold(take: PendingVoiceTake): KeptVoiceTake {
    heldIds.add(take.id);
    const forget = () => {
      // The record first: audio without one is cleared away at the next start.
      remove(`${take.id}.json`);
      remove(take.audio);
      heldIds.delete(take.id);
    };
    return {
      take,
      uri: files.uri(take.audio),
      delivered: async (saveDraft) => {
        // An app that ends before the draft is stored finds the take again at its next start.
        for (let saved = false; !saved;) {
          try {
            await saveDraft();
            saved = true;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_MS));
          }
        }
        forget();
      },
      forget,
    };
  }

  return {
    /** Null on a device that cannot store the take: it is still sent, but has no backup. */
    keep(
      input: Omit<PendingVoiceTake, "id" | "audio" | "savedAt">,
      recording: string,
    ): KeptVoiceTake | null {
      const id = newId();
      const extension = /\.\w+$/.exec(recording)?.[0] ?? "";
      const take = { ...input, id, audio: `${id}${extension}`, savedAt: Date.now() };
      try {
        files.copy(recording, take.audio);
        files.write(`${id}.json`, encodeRecord(take));
      } catch (error) {
        console.warn("[voice-input] could not keep a recording", error);
        remove(`${id}.json`);
        remove(take.audio);
        return null;
      }
      return hold(take);
    },

    /** The takes an earlier run of the app left behind, oldest first. */
    load(): ReadonlyArray<KeptVoiceTake> {
      const names = files.list().filter((name) => !heldIds.has(name.replace(/\.\w+$/, "")));
      const takes: PendingVoiceTake[] = [];
      const unreadable = new Set<string>();
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        try {
          const take = decodeRecord(files.read(name));
          if (names.includes(take.audio)) takes.push(take);
        } catch (error) {
          // The next start may read it, so its audio stays too.
          unreadable.add(name.slice(0, -".json".length));
          console.warn("[voice-input] could not read a kept recording", error);
        }
      }
      const wanted = new Set(takes.flatMap(({ id, audio }) => [`${id}.json`, audio]));
      for (const name of names) {
        if (!wanted.has(name) && !unreadable.has(name.replace(/\.\w+$/, ""))) remove(name);
      }
      return takes.sort((a, b) => a.savedAt - b.savedAt).map(hold);
    },
  };
}
