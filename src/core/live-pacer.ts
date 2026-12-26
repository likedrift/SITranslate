/**
 * 60fps adaptive jitter-buffer text pacer for streaming captions and selection cards.
 * Decouples bursty network SSE arrivals from visual character reveal without adding unbounded lag.
 */
const LATIN_WORD = /[A-Za-z0-9']/;

export interface PacerStep {
  text: string;
  delta: string;
  done: boolean;
}

export interface PacerOptions {
  /** Immediately reveal full target text (e.g. history review, paused, reduced-motion). */
  snap?: boolean;
  /** Accelerate drain because a newer caption is already waiting behind this one. */
  urgent?: boolean;
}

export class SmoothTextPacer {
  private key = '';
  private targetText = '';
  private targetChars: string[] = [];
  private shownChars: string[] = [];
  private budget = 0;
  private lastTick: number | undefined;
  private urgent = false;

  reset() {
    this.key = '';
    this.targetText = '';
    this.targetChars = [];
    this.shownChars = [];
    this.budget = 0;
    this.lastTick = undefined;
    this.urgent = false;
  }

  get currentKey(): string {
    return this.key;
  }

  get displayed(): string {
    return this.hasPending() ? this.shownChars.join('') : this.targetText;
  }

  get target(): string {
    return this.targetText;
  }

  get backlog(): number {
    return Math.max(0, this.targetChars.length - this.shownChars.length);
  }

  hasPending(): boolean {
    return this.shownChars.length < this.targetChars.length;
  }

  /**
   * Update desired target text for the active stream `key`.
   * - Same key + extension: continues smoothly from already-revealed prefix.
   * - Same key + revision: preserves longest common prefix to avoid flashing.
   * - New key: starts fresh from 0 (unless `snap` is true).
   */
  setTarget(key: string, text: string, now: number, options: PacerOptions = {}): string {
    this.urgent = Boolean(options.urgent);
    // Animation frames often repeat the same snapshot. Retain the reveal
    // budget and avoid splitting/comparing the whole caption on every frame.
    if (key === this.key && text === this.targetText && (!options.snap || !this.hasPending())) {
      return this.displayed;
    }
    this.targetText = text;
    const nextChars = Array.from(text);
    if (options.snap || !text) {
      this.key = key;
      this.targetChars = nextChars;
      this.shownChars = nextChars.slice();
      this.budget = 0;
      this.lastTick = now;
      return text;
    }
    if (key !== this.key) {
      this.key = key;
      this.targetChars = nextChars;
      this.shownChars = [];
      this.budget = 0;
      this.lastTick = now;
      // Reveal the very first character immediately so TTFB is never delayed by one frame.
      if (nextChars.length > 0) {
        const firstStep = this.wordAwareAdvance(0, 1);
        this.shownChars = nextChars.slice(0, firstStep);
      }
      return this.displayed;
    }
    // Same key: preserve longest common prefix between already-shown text and updated target.
    let prefix = 0;
    const limit = Math.min(this.shownChars.length, nextChars.length);
    while (prefix < limit && this.shownChars[prefix] === nextChars[prefix]) prefix++;
    const wasIdle = this.shownChars.length >= this.targetChars.length;
    this.targetChars = nextChars;
    if (prefix < this.shownChars.length) {
      this.shownChars = nextChars.slice(0, prefix);
      this.budget = 0;
    }
    if (wasIdle && this.hasPending()) {
      this.lastTick = now;
      // Kick off one character immediately on wake from idle so arrival feels instant.
      const step = this.wordAwareAdvance(this.shownChars.length, 1);
      this.shownChars = this.targetChars.slice(0, step);
    }
    return this.displayed;
  }

  /** Advance displayed text smoothly according to elapsed wall-clock milliseconds. */
  step(now: number): PacerStep {
    if (!this.hasPending()) {
      this.lastTick = now;
      return { text: this.displayed, delta: '', done: true };
    }
    const dt = this.lastTick === undefined ? 0 : Math.max(0, Math.min(120, now - this.lastTick));
    this.lastTick = now;
    const remaining = this.backlog;
    const cps = this.velocityCps(remaining, this.urgent);
    this.budget += (cps * dt) / 1000;
    if (this.budget < 1) {
      return { text: this.displayed, delta: '', done: false };
    }
    const want = Math.min(remaining, Math.floor(this.budget));
    this.budget -= want;
    const prevLen = this.shownChars.length;
    const nextLen = this.wordAwareAdvance(prevLen, want);
    this.shownChars = this.targetChars.slice(0, nextLen);
    const delta = this.targetChars.slice(prevLen, nextLen).join('');
    if (!this.hasPending()) this.budget = 0;
    return { text: this.displayed, delta, done: !this.hasPending() };
  }

  /** Adaptive chase curve: silky smooth for small bursts, rapid catch-up under load. */
  private velocityCps(remaining: number, urgent: boolean): number {
    if (urgent) return Math.max(150, remaining * 9);
    if (remaining <= 6) return 26 + remaining * 3;
    if (remaining <= 24) return 44 + (remaining - 6) * 5.5;
    return Math.max(150, remaining * 8.5);
  }

  /** Avoid cutting right in the middle of a short ASCII/Latin word when advancing. */
  private wordAwareAdvance(from: number, count: number): number {
    let end = Math.min(this.targetChars.length, from + count);
    if (end < this.targetChars.length && LATIN_WORD.test(this.targetChars[end - 1]) && LATIN_WORD.test(this.targetChars[end])) {
      let probe = end;
      while (probe < this.targetChars.length && probe - end < 4 && LATIN_WORD.test(this.targetChars[probe])) probe++;
      if (probe === this.targetChars.length || !LATIN_WORD.test(this.targetChars[probe])) {
        end = probe;
      }
    }
    return end;
  }
}
