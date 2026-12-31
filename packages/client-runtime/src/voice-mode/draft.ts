/** A single local take. Neither time nor meter samples can authorize a send. */
export class VoiceDraft {
  private pressId: symbol | null = null;
  private started = false;
  private released = false;
  private interrupted = false;
  private finished = false;
  private transcript = "";

  static recover(text: string) {
    const draft = new VoiceDraft();
    draft.started = true;
    draft.finished = true;
    draft.transcript = text;
    return draft;
  }

  get text() {
    return this.transcript;
  }

  /** The press that began this take is still down. */
  get held() {
    return this.pressId !== null;
  }

  press(): symbol | null {
    if (this.started) return null;
    this.started = true;
    this.pressId = Symbol();
    return this.pressId;
  }

  release(id: symbol): boolean {
    if (this.pressId !== id) return false;
    this.pressId = null;
    this.released = true;
    return true;
  }

  interrupt() {
    this.pressId = null;
    this.interrupted = true;
  }

  /** A retry can recover the text but cannot repeat a release. */
  finish(text: string): boolean {
    if (!this.started || this.finished) return false;
    this.pressId = null;
    this.finished = true;
    this.transcript = text.trim();
    return this.released && !this.interrupted && this.transcript.length > 0;
  }
}
