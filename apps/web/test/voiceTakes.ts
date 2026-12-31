import type { PendingVoiceTake } from "../src/speech/pendingTakeStore";

/** Reads the stored takes past the app's own code, so a test sees what a restart would find. */
function withTakes<A>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<A>) {
  return new Promise<A>((resolve, reject) => {
    const open = indexedDB.open("t3code:pending-voice-takes", 1);
    open.addEventListener("upgradeneeded", () =>
      open.result.createObjectStore("takes", { keyPath: "id" }),
    );
    open.addEventListener("error", () => reject(open.error));
    open.addEventListener("success", () => {
      const transaction = open.result.transaction("takes", mode);
      const request = use(transaction.objectStore("takes"));
      transaction.addEventListener("complete", () => {
        open.result.close();
        resolve(request.result);
      });
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  });
}

export const readStoredVoiceTakes = (): Promise<PendingVoiceTake[]> =>
  withTakes("readonly", (store) => store.getAll());

/** A take whose text has arrived stays held for a minute, so compare with an earlier look. */
export const countHeldVoiceTakes = async () => ((await navigator.locks.query()).held ?? []).length;

export const storeVoiceTake = (take: PendingVoiceTake) =>
  withTakes("readwrite", (store) => store.put(take));

export const clearStoredVoiceTakes = () => withTakes("readwrite", (store) => store.clear());
