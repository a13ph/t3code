// Apart from threadDraftSync.ts, so the composer does not import the connection with it.
let remoteText: string | null = null;

export function rememberRemoteDraftText(text: string): void {
  remoteText = text;
}

/** Whether `text` was put into a composer by an edit made on another device. */
export const isRemoteDraftText = (text: string): boolean => text === remoteText;
