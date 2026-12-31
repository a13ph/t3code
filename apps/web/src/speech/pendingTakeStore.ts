import type {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import type { AssistantCitationOccurrence } from "../components/chat/assistantCitationCommentDismissal";
import type { ComposerThreadTarget } from "../composerDraftStore";
import { randomUUID } from "../lib/utils";

// A dictation is kept here from Stop until its text is in the draft, so that closing or reloading
// the app while it is sent or retried does not lose it.
const DATABASE_NAME = "t3code:pending-voice-takes";
const STORE_NAME = "takes";
const LOCK_PREFIX = "t3code:pending-voice-take:";
const DELIVERED_PREFIX = "t3code:pending-voice-take-delivered:";
// The browser writes localStorage to disk some seconds late. Until then a crash loses both the
// draft's new text and the delivered mark, and the take must still be there to be sent again.
const DELIVERED_KEEP_MS = 60_000;

/** Where a take's text goes when the editor it was spoken into is no longer there. */
export type VoiceTakePlace = {
  readonly draft: ComposerThreadTarget;
  /** The draft's thread, or the one it becomes: it takes the text once the draft was sent. */
  readonly thread: ScopedThreadRef;
  /** The draft opens on a route of its own, not on its thread's. */
  readonly draftRoute: boolean;
  /** The text belongs into this citation's comment. */
  readonly citation?: AssistantCitationOccurrence | undefined;
  /** The text answers this question, and goes to `draft` only once its request is closed. */
  readonly question?: { readonly requestId: RuntimeRequestId; readonly ownerKey: string };
};

export type PendingVoiceTake = {
  readonly id: string;
  readonly ownerKey: string;
  readonly label: string | null;
  readonly place: VoiceTakePlace;
  readonly draft: {
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  };
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly projectName: string | null;
  /** The consent the take was recorded under. Any other destination needs a new press. */
  readonly grantId: string | null;
  readonly audio: Blob;
  readonly savedAt: number;
};

/** This window's hold on a take. The first call ends it, later ones do nothing. */
export type HeldVoiceTake = {
  /** The text is in the draft; `draftSaved` when that draft has reached its storage. */
  readonly delivered: (draftSaved: boolean) => void;
  /** The audio was given up. */
  readonly forget: () => void;
  /** Leaves the take for another session or window. */
  readonly release: () => void;
};

let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
    });
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => {
        database = undefined;
        db.close();
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", forget);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
  }));
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A>,
): Promise<A> {
  // Strict: the next thing to happen may be the app being killed.
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode, {
    durability: "strict",
  });
  const request = use(transaction.objectStore(STORE_NAME));
  await new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
  return request.result;
}

const removeTake = (id: string) => withStore("readwrite", (store) => store.delete(id));

function markDelivered(id: string): void {
  try {
    localStorage.setItem(DELIVERED_PREFIX + id, "1");
  } catch {}
}

function wasDelivered(id: string): boolean {
  try {
    return localStorage.getItem(DELIVERED_PREFIX + id) !== null;
  } catch {
    return false;
  }
}

function clearDelivered(id: string): void {
  try {
    localStorage.removeItem(DELIVERED_PREFIX + id);
  } catch {}
}

/** Resolves with the lock's release, or null while another window holds the take. */
function lockTake(id: string): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(LOCK_PREFIX + id, { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(null);
        return new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });
}

/** Takes this window works on, from before their lock is granted until it is released. */
const heldIds = new Set<string>();
let waiting: ReadonlyArray<PendingVoiceTake> = [];
const listeners = new Set<() => void>();

function publish(next: ReadonlyArray<PendingVoiceTake>): void {
  if (next.length === 0 && waiting.length === 0) return;
  waiting = next;
  for (const listener of listeners) listener();
}

let refreshes = 0;

async function refresh(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const refreshId = ++refreshes;
  try {
    const stored = (await withStore("readonly", (store) => store.getAll())) as PendingVoiceTake[];
    if (refreshId !== refreshes) return;
    publish(
      stored
        .filter(({ id }) => !heldIds.has(id) && !wasDelivered(id))
        .sort((a, b) => a.savedAt - b.savedAt),
    );
    for (const { id } of stored) {
      if (!heldIds.has(id) && wasDelivered(id)) await removeTake(id).then(() => clearDelivered(id));
    }
  } catch {}
}

function hold(id: string, ready: Promise<unknown>, unlock: () => void): HeldVoiceTake {
  let ended = false;
  // Follows the save, which may still be running.
  const end = (finish: () => Promise<unknown> | void) => {
    if (ended) return;
    ended = true;
    void ready
      .then(finish, finish)
      .catch(() => undefined)
      .then(() => {
        heldIds.delete(id);
        unlock();
        return refresh();
      });
  };
  return {
    delivered: (draftSaved) => {
      if (ended) return;
      if (draftSaved) markDelivered(id);
      end(async () => {
        await new Promise((resolve) => setTimeout(resolve, DELIVERED_KEEP_MS));
        await removeTake(id);
        clearDelivered(id);
      });
    },
    forget: () => end(() => removeTake(id)),
    release: () => end(() => undefined),
  };
}

/** Stores a take that was just recorded. A browser that cannot store it only loses the backup. */
export function keepVoiceTake(
  take: Omit<PendingVoiceTake, "id" | "audio" | "savedAt">,
  audio: Promise<Blob>,
): HeldVoiceTake {
  const id = randomUUID();
  const savedAt = Date.now();
  heldIds.add(id);
  let unlock: (() => void) | null = null;
  const saved = (async () => {
    // Locked before it is stored, so no other window ever sees it free.
    unlock = await lockTake(id);
    const record: PendingVoiceTake = { ...take, id, audio: await audio, savedAt };
    await withStore("readwrite", (store) => store.put(record));
  })();
  return hold(id, saved, () => unlock?.());
}

/** Takes over a waiting take with its audio, or null when it is gone or another window has it. */
export async function claimVoiceTake(
  id: string,
): Promise<{ readonly take: PendingVoiceTake; readonly held: HeldVoiceTake } | null> {
  if (heldIds.has(id)) return null;
  heldIds.add(id);
  publish(waiting.filter((take) => take.id !== id));
  let unlock: (() => void) | null = null;
  try {
    unlock = await lockTake(id);
    // Read under the lock: the window that had it may just have finished it.
    const stored = unlock
      ? ((await withStore("readonly", (store) => store.get(id))) as PendingVoiceTake | undefined)
      : undefined;
    if (unlock && stored && !wasDelivered(id)) {
      const held = hold(id, Promise.resolve(), unlock);
      try {
        // A stored blob can turn out unreadable, which no retry would change.
        const audio = new Blob([await stored.audio.arrayBuffer()], { type: stored.audio.type });
        if (audio.size > 0) return { take: { ...stored, audio }, held };
      } catch {}
      held.forget();
      return null;
    }
  } catch {}
  heldIds.delete(id);
  unlock?.();
  return null;
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    void refresh();
    // Another window may have closed and left its take behind.
    window.addEventListener("focus", refresh);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("focus", refresh);
  };
}

/** Stored takes that no session works on, oldest first. */
export function usePendingVoiceTakes(): ReadonlyArray<PendingVoiceTake> {
  return useSyncExternalStore(subscribe, () => waiting);
}
