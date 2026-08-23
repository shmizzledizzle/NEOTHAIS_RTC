/**
 * NEOTHAIS RTC — text target and efficiency meter
 *
 * Stands in for the platform's input connection (Android `InputConnection`,
 * iOS `UITextDocumentProxy`). It is a plain buffer plus a caret, deliberately not a
 * `<textarea>`: focusing a real input on a phone would summon the OS keyboard over the
 * top of ours.
 *
 * It also counts what the spec is actually claiming. §1 promises fewer, larger targets
 * and chorded bigrams; "characters per gesture" is the number that tells you whether the
 * layout delivers, and it is the one metric worth watching while tuning.
 */

export class Editor {
  /**
   * @param {{textEl: HTMLElement, statsEl?: HTMLElement}} opts
   */
  constructor({ textEl, statsEl = null }) {
    this.textEl = textEl;
    this.statsEl = statsEl;
    this.text = '';
    this.stats = { gestures: 0, chars: 0, chords: 0, backspaces: 0, rejects: 0 };
    this.render();
  }

  insert(text) {
    this.text += text;
    this.stats.chars += text.length;
    this.render();
  }

  backspace() {
    if (!this.text) return;
    // Step back over a surrogate pair rather than splitting an emoji in half.
    const codePoints = [...this.text];
    codePoints.pop();
    this.text = codePoints.join('');
    this.stats.backspaces += 1;
    this.render();
  }

  command(name) {
    switch (name) {
      case 'SPACE':
        this.insert(' ');
        break;
      case 'ENTER':
        this.insert('\n');
        break;
      case 'TAB':
        this.insert('\t');
        break;
      case 'BACKSPACE':
        this.backspace();
        break;
      default:
        break;
    }
  }

  clear() {
    this.text = '';
    this.stats = { gestures: 0, chars: 0, chords: 0, backspaces: 0, rejects: 0 };
    this.render();
  }

  /** Characters produced per completed gesture — 1.0 is a plain one-key-one-letter board. */
  get efficiency() {
    return this.stats.gestures ? this.stats.chars / this.stats.gestures : 0;
  }

  render() {
    this.textEl.textContent = this.text;
    this.textEl.dataset.empty = this.text === '' ? 'true' : 'false';
    this.textEl.scrollTop = this.textEl.scrollHeight;

    if (!this.statsEl) return;
    const { gestures, chars, chords, backspaces } = this.stats;
    const fields = [
      ['chars', chars],
      ['gestures', gestures],
      ['chars/gesture', gestures ? this.efficiency.toFixed(2) : '—'],
      ['chords', chords],
      ['backspaces', backspaces],
    ];
    this.statsEl.innerHTML = fields
      .map(([label, value]) => `<span class="stat"><b>${value}</b>${label}</span>`)
      .join('');
  }
}
