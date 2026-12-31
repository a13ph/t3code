import type {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { onThreadRequestsResolved } from "@t3tools/client-runtime/state/thread-requests";
import { useSyncExternalStore } from "react";

import type { AssistantCitationOccurrence } from "../components/chat/assistantCitationCommentDismissal";
import type { ComposerThreadTarget } from "../composerDraftStore";
import { randomUUID } from "../lib/utils";

// A dictation is kept here from Stop until its text is in the draft, so that closing or reloading
// the app while it is sent or retried does not lose it.
const DATABASE_NAME = "t3code:pending-voice-takes";
const STORE_NAME = "takes";
const LOCK_PREFIX = "t3code:pending-voice-take:";
const MARK_PREFIX = "t3code:pending-voice-take-delivered:";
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

/** A stored take that no session works on. */
export type WaitingVoiceTake = PendingVoiceTake & {
  /** Its text was in the answer to its question, which is not stored itself. */
  readonly answered: boolean;
};

/** This window's hold on a take. The first call ends it, later ones do nothing. */
export type HeldVoiceTake = {
  /** The text is in the draft. `saveDraft` tells whether that draft reached its storage. */
  readonly delivered: (saveDraft: () => boolean) => void;
  /** The text is in an unsent answer, which a restart loses: kept until the question closes. */
  readonly answered: (place: VoiceTakePlace, saveDraft: () => boolean) => void;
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

type VoiceTakeMark = "delivered" | "answered";

function markTake(id: string, mark: VoiceTakeMark): void {
  try {
    localStorage.setItem(MARK_PREFIX + id, mark);
  } catch {}
}

function hasMark(id: string, mark: VoiceTakeMark): boolean {
  try {
    return localStorage.getItem(MARK_PREFIX + id) === mark;
  } catch {
    return false;
  }
}

async function removeTake(id: string): Promise<void> {
  await withStore("readwrite", (store) => store.delete(id));
  try {
    localStorage.removeItem(MARK_PREFIX + id);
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
let waiting: ReadonlyArray<WaitingVoiceTake> = [];
const listeners = new Set<() => void>();

function publish(next: ReadonlyArray<WaitingVoiceTake>): void {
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
    // Another window shows the takes it works on itself.
    const locks = (await navigator.locks.query()).held ?? [];
    if (refreshId !== refreshes) return;
    const free = stored.filter(
      ({ id }) => !heldIds.has(id) && !locks.some(({ name }) => name === LOCK_PREFIX + id),
    );
    publish(
      free
        .filter(({ id }) => !hasMark(id, "delivered"))
        .map((take) => ({ ...take, answered: hasMark(take.id, "answered") }))
        .sort((a, b) => a.savedAt - b.savedAt),
    );
    for (const { id } of free) if (hasMark(id, "delivered")) await removeTake(id);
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
  const delivered = (saveDraft: () => boolean) => {
    if (ended) return;
    const save = () => {
      const saved = saveDraft();
      if (saved) markTake(id, "delivered");
      return saved;
    };
    let saved = save();
    end(async () => {
      // A draft that cannot be stored now, on a full disk, is tried again.
      for (let settled = false; !settled;) {
        settled = saved;
        await new Promise((resolve) => setTimeout(resolve, DELIVERED_KEEP_MS));
        saved ||= save();
      }
      await removeTake(id);
    });
  };
  return {
    delivered,
    answered: ({ thread, question }, saveDraft) => {
      if (ended) return;
      markTake(id, "answered");
      const stop = onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
        if (
          environmentId !== thread.environmentId ||
          threadId !== thread.threadId ||
          (question && pendingRequestIds.includes(question.requestId))
        )
          return;
        stop();
        delivered(saveDraft);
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
    if (unlock && stored && !hasMark(id, "delivered")) {
      const held = hold(id, Promise.resolve(), unlock);
      try {
        const audio = new Blob([await stored.audio.arrayBuffer()], { type: stored.audio.type });
        if (audio.size > 0) return { take: { ...stored, audio }, held };
        held.forget();
      } catch {
        // Still held, so that only the next start of the app tries to read it again.
      }
      return null;
    }
  } catch {}
  heldIds.delete(id);
  unlock?.();
  return null;
}

/** Gives up a take that no session works on. */
export async function discardVoiceTake(id: string): Promise<void> {
  (await claimVoiceTake(id))?.held.forget();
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
export function usePendingVoiceTakes(): ReadonlyArray<WaitingVoiceTake> {
  return useSyncExternalStore(subscribe, () => waiting);
}
