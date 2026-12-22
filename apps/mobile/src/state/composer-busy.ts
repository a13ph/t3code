// Apart from the voice input, so the draft sync does not load the recorder with it.
let isDictating = false;

/** A dictation is written into the draft it began in, and is lost when that draft is replaced. */
export function setComposerDictating(value: boolean): void {
  isDictating = value;
}

export const isComposerDictating = (): boolean => isDictating;
