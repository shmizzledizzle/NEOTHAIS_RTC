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
  constructor({ enabled = true, bridge = null } = {}) {
    this.enabled = enabled;
    // Prefer the host's vibrator. `navigator.vibrate` is gated on user activation, which a
    // WebView hosted inside an IME does not reliably acquire: the call is refused and the
    // console fills with policy notices, one per keystroke.
    this.bridge = bridge && typeof bridge.vibrate === 'function' ? bridge : null;
    this.supported =
      this.bridge !== null ||
      (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function');
  }

  fire(kind) {
    if (!this.enabled || !this.supported) return;
    const pattern = PATTERNS[kind];
    if (pattern === undefined) return;
    try {
      if (this.bridge) {
        // The bridge takes a single duration; a pattern's total buzz time is close enough.
        const ms = Array.isArray(pattern)
          ? pattern.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0)
          : pattern;
        this.bridge.vibrate(Math.round(ms));
      } else {
        navigator.vibrate(pattern);
      }
    } catch {
      // A missed buzz is never worth breaking the keystroke over.
    }
  }
}
