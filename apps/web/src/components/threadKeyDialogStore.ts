import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { randomUUID } from "../lib/utils";

interface ThreadKeyRequest {
  /** New for each opening, so the dialog starts fresh. */
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
}

export const useThreadKeyRequest = create<{ request: ThreadKeyRequest | null }>(() => ({
  request: null,
}));

export function openThreadKeyDialog(threadRef: ScopedThreadRef): void {
  useThreadKeyRequest.setState({ request: { key: randomUUID(), threadRef } });
}

export function closeThreadKeyDialog(request: ThreadKeyRequest): void {
  if (useThreadKeyRequest.getState().request === request) {
    useThreadKeyRequest.setState({ request: null });
  }
}
