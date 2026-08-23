/**
 * NEOTHAIS RTC — haptic engine (spec §6.3)
 *
 * Distinct micro-patterns so zone crossings, commits and chord completions feel different
 * without looking at the screen. `navigator.vibrate` is Android-only; on iOS Safari this
 * degrades to silence, which is why the renderer also carries visual feedback for every
 * event that has a haptic.
 */

const PATTERNS = {
  light: 8,          // touch-down on a zone
  selection: 5,      // crossing a zone boundary mid-stroke
  commit: 12,        // a character landed
  chord: [10, 24, 14], // a bigram chord fired — deliberately a triplet
  heavy: 26,         // symbol wheel opened
  reject: [4, 30, 4], // gesture understood but produced nothing
};

export class Haptics {
  constructor({ enabled = true } = {}) {
    this.enabled = enabled;
    this.supported = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
  }

  fire(kind) {
    if (!this.enabled || !this.supported) return;
    const pattern = PATTERNS[kind];
    if (pattern === undefined) return;
    try {
      navigator.vibrate(pattern);
    } catch {
      // Some browsers throw when the page is not user-activated yet; a missed buzz is
      // never worth breaking the keystroke over.
    }
  }
}
