/**
 * NEOTHAIS RTC — emoji picker and settings panels
 *
 * Both are overlays that cover the keyboard surface while open, and both work identically
 * in the browser demo and inside the Android keyboard: they commit through the same sink
 * the gesture engine uses, and they read and write the same preferences.
 *
 * Neither is a gesture. Emoji is browse-and-pick, and settings are set once — spending arc
 * gestures on either would cost the eight primary targets §3 is built around. They get
 * buttons in the keyboard chrome instead.
 */

/**
 * A categorised grid of things to insert — emoji, or symbols the arcs have no room for.
 *
 * Identical machinery either way: tabs across the top, a scrolling grid, a recently-used
 * category that builds itself from what gets picked. Everything commits as text through the
 * same sink the gesture engine uses, so a non-letter also ends the current word.
 */
export class PickerPanel {
  /**
   * @param {{root: HTMLElement, onPick: (emoji: string) => void, onClose: () => void}} opts
   */
  constructor({ root, onPick, onClose, label = 'Picker' }) {
    this.root = root;
    this.onPick = onPick;
    this.onClose = onClose;
    this.label = label;
    this.data = null;
    this.category = 0;
    this.recent = [];
    this.built = false;
  }

  setData(data) {
    this.data = data;
  }

  setRecent(list) {
    this.recent = Array.isArray(list) ? list.slice(0, 24) : [];
  }

  get isOpen() {
    return this.root.dataset.open === 'true';
  }

  open() {
    if (!this.data) return;
    this.#build();
    this.root.dataset.open = 'true';
  }

  close() {
    this.root.dataset.open = 'false';
  }

  #build() {
    this.root.innerHTML = '';

    const tabs = document.createElement('div');
    tabs.className = 'panel-tabs';

    const grid = document.createElement('div');
    grid.className = 'emoji-grid';

    const categories = this.recent.length
      ? [{ name: 'Recent', icon: '🕘', items: this.recent }, ...this.data.categories]
      : this.data.categories;

    const showCategory = (index) => {
      this.category = index;
      for (const [i, tab] of [...tabs.children].entries()) {
        tab.classList.toggle('is-active', i === index);
      }
      grid.innerHTML = '';
      for (const emoji of categories[index].items) {
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'emoji';
        cell.textContent = emoji;
        cell.setAttribute('aria-label', emoji);
        // pointerdown, not click: a 300ms tap delay makes a picker feel broken.
        cell.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          this.onPick(emoji);
        });
        grid.append(cell);
      }
      grid.scrollTop = 0;
    };

    for (const [i, category] of categories.entries()) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'panel-tab';
      tab.textContent = category.icon;
      tab.title = category.name;
      tab.setAttribute('aria-label', category.name);
      tab.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        showCategory(i);
      });
      tabs.append(tab);
    }

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'panel-close';
    close.textContent = '✕';
    close.setAttribute('aria-label', `Close ${this.label.toLowerCase()}`);
    close.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.onClose();
    });

    const bar = document.createElement('div');
    bar.className = 'panel-bar';
    bar.append(tabs, close);

    this.root.append(bar, grid);
    showCategory(Math.min(this.category, categories.length - 1));
    this.built = true;
  }
}

/**
 * Settings, including the accessibility ones.
 *
 * Reachable from the keyboard itself rather than only from the app's launcher screen: as a
 * system keyboard there is no other way in, and letter size is exactly the thing someone
 * needs to change while looking at the letters.
 */
export class SettingsPanel {
  /**
   * @param {{root: HTMLElement, prefs: object, onChange: (patch: object) => void,
   *          onClose: () => void, onReset: () => void, capabilities?: object}} opts
   */
  constructor({ root, prefs, onChange, onClose, onReset, capabilities = {} }) {
    this.root = root;
    this.prefs = prefs;
    this.onChange = onChange;
    this.onClose = onClose;
    this.onReset = onReset;
    this.capabilities = capabilities;
  }

  get isOpen() {
    return this.root.dataset.open === 'true';
  }

  open() {
    this.#build();
    this.root.dataset.open = 'true';
  }

  close() {
    this.root.dataset.open = 'false';
  }

  #row(label, hint, control) {
    const row = document.createElement('div');
    row.className = 'setting';
    const text = document.createElement('div');
    text.className = 'setting-text';
    const name = document.createElement('span');
    name.className = 'setting-name';
    name.textContent = label;
    text.append(name);
    if (hint) {
      const note = document.createElement('span');
      note.className = 'setting-hint';
      note.textContent = hint;
      text.append(note);
    }
    row.append(text, control);
    return row;
  }

  #slider(key, { min, max, step, format }) {
    const wrap = document.createElement('div');
    wrap.className = 'setting-slider';
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(this.prefs[key]);
    const value = document.createElement('span');
    value.className = 'setting-value';
    value.textContent = format(this.prefs[key]);
    input.addEventListener('input', () => {
      const next = Number(input.value);
      value.textContent = format(next);
      this.onChange({ [key]: next });
    });
    wrap.append(input, value);
    return wrap;
  }

  #select(key, options) {
    const select = document.createElement('select');
    for (const [val, label] of options) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      select.append(opt);
    }
    select.value = String(this.prefs[key]);
    select.addEventListener('change', () => this.onChange({ [key]: select.value }));
    return select;
  }

  #toggle(key) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(this.prefs[key]);
    input.addEventListener('change', () => this.onChange({ [key]: input.checked }));
    return input;
  }

  #build() {
    this.root.innerHTML = '';

    const bar = document.createElement('div');
    bar.className = 'panel-bar';
    const title = document.createElement('span');
    title.className = 'panel-title';
    title.textContent = 'Settings';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'panel-close';
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Close settings');
    close.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.onClose();
    });
    bar.append(title, close);

    const list = document.createElement('div');
    list.className = 'setting-list';

    list.append(
      this.#row('Letter size', 'Primary letters and flick hints', this.#slider('scale', {
        min: 0.7, max: 1.8, step: 0.05, format: (v) => `${Math.round(v * 100)}%`,
      })),
      this.#row('Flick hints', 'Active only gives each ring room to read', this.#select('hints', [
        ['active', 'Active zone only'], ['all', 'All at once'], ['off', 'Off'],
      ])),
      this.#row('Swipe sensitivity', 'How readily a swipe beats a tap', this.#select('sensitivity', [
        ['easy', 'Easy · swipes win'], ['balanced', 'Balanced'], ['precise', 'Precise · taps win'],
      ])),
      this.#row('Suggestions', 'Offered, never applied on their own', this.#toggle('suggest')),
      this.#row('Haptics', 'Buzz on each keystroke', this.#toggle('haptics')),
      this.#row('Frosted glass', 'Turn off if the keyboard feels sluggish', this.#toggle('frost')),
      this.#row('Reduce motion', 'No trail, no zone animation', this.#toggle('reducedMotion')),
    );

    if (this.capabilities.keyboardHeight) {
      list.append(
        this.#row('Keyboard height', 'Taller lifts the arcs off the bottom edge', this.#slider('heightDp', {
          min: 180, max: 300, step: 4, format: (v) => `${Math.round(v)}dp`,
        })),
      );
    }

    list.append(
      this.#row('Layout', 'V1 is the original spec mapping', this.#select('layout', [
        ['v2', 'V2 · collision-free'], ['v1', 'V1 · spec literal'],
      ])),
      this.#row('Gesture log', 'Shows how each stroke was read', this.#toggle('log')),
    );

    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'setting-reset';
    reset.textContent = 'Reset everything';
    reset.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.onReset();
    });
    list.append(reset);

    this.root.append(bar, list);
  }
}

/** Load a bundled picker set (browser). */
export async function loadPickerSet(url) {
  const res = await fetch(url, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  return res.json();
}
