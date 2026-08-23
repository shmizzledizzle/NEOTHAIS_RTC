/**
 * NEOTHAIS RTC — word suggestions
 *
 * Suggestions, deliberately not autocorrect. The distinction is the whole design:
 *
 *   - Nothing is ever substituted. A suggestion becomes text only when it is tapped.
 *     Space, enter and punctuation never accept one, so what you typed is what you get —
 *     §1.5's determinism still holds for the act of typing.
 *   - There is no scoring of what you "meant". These are prefix completions of the letters
 *     actually committed, ranked by how common the word is. A typo produces no suggestion
 *     rather than a confident wrong guess.
 *
 * The word list is bundled, so nothing leaves the device (§1.5's no-telemetry claim, which
 * the Android build enforces by holding no INTERNET permission).
 */

/** Words the list will never suggest, however common: they are noise mid-sentence. */
const STOP_COMPLETIONS = new Set(['www', 'http', 'https']);

export class Predictor {
  /**
   * @param {string[]} words frequency-ranked, most common first
   * @param {{maxSuggestions?: number, minPrefix?: number}} [opts]
   */
  constructor(words, opts = {}) {
    this.maxSuggestions = opts.maxSuggestions ?? 3;
    this.minPrefix = opts.minPrefix ?? 1;

    // Bucket by first letter so a keystroke scans hundreds of words, not thousands.
    this.byInitial = new Map();
    this.rank = new Map();
    words.forEach((word, i) => {
      const w = word.toLowerCase();
      if (STOP_COMPLETIONS.has(w)) return;
      if (!this.rank.has(w)) this.rank.set(w, i);
      const key = w[0];
      if (!this.byInitial.has(key)) this.byInitial.set(key, []);
      this.byInitial.get(key).push(w);
    });

    /** Words the user has actually accepted, which outrank the static list. */
    this.learned = new Map();
  }

  /**
   * Completions for a partly typed word.
   *
   * @param {string} prefix letters committed since the last word break
   * @returns {string[]} up to `maxSuggestions` words, capitalisation matched to the prefix
   */
  suggest(prefix) {
    if (typeof prefix !== 'string') return [];
    const lower = prefix.toLowerCase();
    if (lower.length < this.minPrefix || !/^[a-z]+$/.test(lower)) return [];

    const pool = this.byInitial.get(lower[0]);
    if (!pool) return [];

    const scored = [];
    for (const word of pool) {
      // Strict extensions only: echoing back a word already fully typed helps nobody.
      if (word.length <= lower.length || !word.startsWith(lower)) continue;
      const learnedCount = this.learned.get(word) ?? 0;
      // Shorter completions first among equally common words — they are the likelier
      // finish, and they cost fewer gestures to have typed by hand.
      const score = this.rank.get(word) + (word.length - lower.length) * 12 - learnedCount * 400;
      scored.push({ word, score });
    }

    scored.sort((a, b) => a.score - b.score);
    return scored.slice(0, this.maxSuggestions).map((s) => matchCase(prefix, s.word));
  }

  /** Record an accepted suggestion so it ranks higher next time. */
  learn(word) {
    if (typeof word !== 'string' || !word) return;
    const w = word.toLowerCase();
    this.learned.set(w, (this.learned.get(w) ?? 0) + 1);
    if (!this.rank.has(w)) {
      // A word the static list never had; give it a mid-table rank so it can compete.
      this.rank.set(w, 3000);
      const key = w[0];
      if (!this.byInitial.has(key)) this.byInitial.set(key, []);
      this.byInitial.get(key).push(w);
    }
  }

  /** Serialise the learned words for persistence. */
  exportLearned() {
    return Object.fromEntries(this.learned);
  }

  importLearned(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const [word, count] of Object.entries(obj)) {
      if (typeof count === 'number' && count > 0) {
        this.learned.set(word, count);
        if (!this.rank.has(word)) this.learn(word);
      }
    }
  }
}

/** Apply the prefix's capitalisation to a lower-case completion. */
export function matchCase(prefix, word) {
  if (!prefix) return word;
  if (prefix === prefix.toUpperCase() && prefix.length > 1) return word.toUpperCase();
  if (prefix[0] === prefix[0].toUpperCase()) return word[0].toUpperCase() + word.slice(1);
  return word;
}

/**
 * Tracks the word being typed, so suggestions have a prefix to work from.
 *
 * The keyboard cannot read the text field it is typing into (an InputConnection round trip
 * from the WebView bridge would have to block the UI thread), so the prefix is accumulated
 * from what the engine commits. Anything that is not a letter ends the word, and moving to
 * a new field resets it.
 */
export class WordTracker {
  constructor() {
    this.word = '';
  }

  /** Feed committed text. Returns the current prefix. */
  push(text) {
    for (const ch of text) {
      if (/[a-zA-Z']/.test(ch)) this.word += ch;
      else this.word = '';
    }
    return this.word;
  }

  /** A backspace removes one character from the tracked word, if we still have one. */
  backspace() {
    this.word = this.word.slice(0, -1);
    return this.word;
  }

  /** Space, enter, tab, or a new text field: the word is finished. */
  reset() {
    this.word = '';
    return this.word;
  }
}

/** Load the bundled frequency list (browser). */
export async function loadPredictor(url = './data/words-en.json', opts) {
  const res = await fetch(url, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`Failed to fetch word list ${url}: HTTP ${res.status}`);
  const data = await res.json();
  return new Predictor(data.words, opts);
}
