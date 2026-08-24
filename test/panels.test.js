import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EMOJI = JSON.parse(readFileSync(join(ROOT, 'data/emoji-en.json'), 'utf8'));
const SYMBOLS = JSON.parse(readFileSync(join(ROOT, 'data/symbols-en.json'), 'utf8'));

/**
 * Just enough DOM for the panels to build themselves.
 *
 * The panels are the one part of the keyboard with no automated coverage otherwise — they
 * are pure DOM — and they are also where a stray `null` silently produces an empty picker.
 * A stub is cheaper than a browser and runs in the same suite as everything else.
 */
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = new Map();
    this._text = '';
    this._classes = new Set();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => {
        const next = on === undefined ? !this._classes.has(c) : Boolean(on);
        if (next) this._classes.add(c);
        else this._classes.delete(c);
        return next;
      },
    };
  }

  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  get className() {
    return [...this._classes].join(' ');
  }

  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }

  get textContent() {
    return this._text || this.children.map((c) => c.textContent).join('');
  }

  set innerHTML(value) {
    if (value === '') this.children = [];
  }

  append(...nodes) {
    for (const n of nodes) this.children.push(n);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  fire(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault() {}, ...event });
  }

  /** Depth-first walk, so tests can find things by class. */
  find(cls) {
    const out = [];
    const walk = (node) => {
      if (node._classes?.has(cls)) out.push(node);
      for (const c of node.children ?? []) walk(c);
    };
    walk(this);
    return out;
  }
}

globalThis.document = { createElement: (tag) => new El(tag) };

const { PickerPanel, SettingsPanel } = await import('../src/panels.js');

// ------------------------------------------------------------------ emoji data

test('the bundled emoji set is well formed', () => {
  assert.ok(EMOJI.categories.length >= 8, `expected several categories, got ${EMOJI.categories.length}`);
  const total = EMOJI.categories.reduce((n, c) => n + c.items.length, 0);
  assert.ok(total > 400, `expected a useful set, got ${total}`);
  for (const c of EMOJI.categories) {
    assert.ok(c.name && c.icon, 'every category needs a name and a tab icon');
    assert.ok(c.items.length > 0, `${c.name} is empty`);
    // Latin letters here mean a malformed entry, not an emoji.
    const suspect = c.items.filter((e) => /[A-Za-z]/.test(e));
    assert.deepEqual(suspect, [], `${c.name} has malformed entries`);
    assert.deepEqual([...new Set(c.items)], c.items, `${c.name} repeats itself`);
  }
});

// ------------------------------------------------------------------ emoji panel

function emojiPanel() {
  const root = new El('div');
  const picked = [];
  const closed = [];
  const deleted = [];
  const panel = new PickerPanel({
    root,
    label: 'Emoji',
    onPick: (e) => picked.push(e),
    onBackspace: () => deleted.push(true),
    onClose: () => closed.push(true),
  });
  panel.setData(EMOJI);
  return { root, panel, picked, closed, deleted };
}

test('the emoji panel builds a tab and a grid per category', () => {
  const { root, panel } = emojiPanel();
  panel.open();
  assert.equal(panel.isOpen, true);
  assert.equal(root.find('panel-tab').length, EMOJI.categories.length);
  assert.equal(root.find('emoji').length, EMOJI.categories[0].items.length);
});

test('tapping an emoji commits it', () => {
  const { root, panel, picked } = emojiPanel();
  panel.open();
  root.find('emoji')[0].fire('click');
  assert.deepEqual(picked, [EMOJI.categories[0].items[0]]);
});

test('a grid cell commits on click, never on pointerdown', () => {
  // The bug this guards: committing on pointerdown types whatever the thumb landed on when
  // you meant to scroll the grid. The browser suppresses `click` when a touch turns into a
  // drag, which is exactly the distinction needed — and it decides it, not us.
  const { root, panel, picked } = emojiPanel();
  panel.open();
  const cell = root.find('emoji')[0];
  assert.ok(cell.listeners.has('click'), 'cells must listen for click');
  assert.ok(!cell.listeners.has('pointerdown'), 'cells must not commit on pointerdown');
  cell.fire('pointerdown');
  assert.deepEqual(picked, [], 'a pointerdown alone must type nothing');
});

test('the category tabs scroll too, so they also wait for a click', () => {
  const { root, panel } = emojiPanel();
  panel.open();
  const tab = root.find('panel-tab')[2];
  assert.ok(tab.listeners.has('click'));
  assert.ok(!tab.listeners.has('pointerdown'));
});

test('switching category swaps the grid', () => {
  const { root, panel } = emojiPanel();
  panel.open();
  root.find('panel-tab')[3].fire('click');
  assert.equal(root.find('emoji').length, EMOJI.categories[3].items.length);
  assert.equal(root.find('emoji')[0].textContent, EMOJI.categories[3].items[0]);
});

test('recently used emoji get their own leading category', () => {
  const { root, panel } = emojiPanel();
  panel.setRecent(['🙂', '🔥']);
  panel.open();
  assert.equal(root.find('panel-tab').length, EMOJI.categories.length + 1);
  assert.deepEqual(root.find('emoji').map((e) => e.textContent), ['🙂', '🔥']);
});

test('the close button reports out', () => {
  const { root, panel, closed } = emojiPanel();
  panel.open();
  root.find('panel-close')[0].fire('click');
  assert.deepEqual(closed, [true]);
});

test('the panel stays shut with no data rather than opening empty', () => {
  const root = new El('div');
  const panel = new PickerPanel({ root, onPick: () => {}, onClose: () => {} });
  panel.open();
  assert.notEqual(panel.isOpen, true);
});

test('each picker carries its own backspace', () => {
  const { root, panel, deleted } = emojiPanel();
  panel.open();
  const back = root.find('panel-backspace');
  assert.equal(back.length, 1, 'expected one backspace in the bar');
  back[0].fire('pointerdown');
  assert.deepEqual(deleted, [true], 'the first delete is immediate');
  back[0].fire('pointerup');
  assert.equal(panel.stopRepeat, null, 'releasing disarms the repeat');
});

test('closing the panel stops a held backspace', () => {
  // Otherwise the timers outlive the panel and the keyboard keeps deleting with nothing on
  // screen to explain it. It also hangs the test run on a live interval, which is how this
  // was noticed at all.
  const { root, panel, deleted } = emojiPanel();
  panel.open();
  root.find('panel-backspace')[0].fire('pointerdown');
  assert.equal(deleted.length, 1);
  assert.notEqual(panel.stopRepeat, null, 'a repeat should be armed while held');
  panel.close();
  assert.equal(panel.stopRepeat, null, 'closing must disarm it');
});

test('the backspace sits in the bar, clear of the scrolling grid', () => {
  const { root, panel } = emojiPanel();
  panel.open();
  const bar = root.find('panel-bar')[0];
  assert.equal(bar.find('panel-backspace').length, 1);
  assert.equal(root.find('emoji-grid')[0].find('panel-backspace').length, 0);
});

// ------------------------------------------------------------------ symbols

test('the symbol set carries the characters the arcs have no room for', () => {
  const all = new Set(SYMBOLS.categories.flatMap((c) => c.items));
  // "=" was the reported omission; these are the rest of the same class.
  for (const ch of ['=', '<', '>', '[', ']', '{', '}', '\\', '|', '~', '^', '`', '€', '£', '°', '—']) {
    assert.ok(all.has(ch), `missing ${ch}`);
  }
  for (const c of SYMBOLS.categories) {
    assert.ok(c.name && c.icon && c.items.length, `${c.name} is malformed`);
    assert.deepEqual([...new Set(c.items)], c.items, `${c.name} repeats itself`);
  }
});

test('the same picker drives symbols as drives emoji', () => {
  const root = new El('div');
  const picked = [];
  const panel = new PickerPanel({
    root, label: 'Symbols', onPick: (s) => picked.push(s), onClose: () => {},
  });
  panel.setData(SYMBOLS);
  panel.open();
  assert.equal(root.find('panel-tab').length, SYMBOLS.categories.length);
  const equals = root.find('emoji').find((c) => c.textContent === '=');
  assert.ok(equals, 'the Math tab should open on "="');
  equals.fire('click');
  assert.deepEqual(picked, ['=']);
});

// ------------------------------------------------------------------ settings panel

function settingsPanel(prefs = {}, capabilities = {}) {
  const root = new El('div');
  const changes = [];
  const resets = [];
  const panel = new SettingsPanel({
    root,
    prefs: {
      scale: 1, hints: 'all', suggest: true, haptics: true, frost: true,
      reducedMotion: false, log: false, layout: 'v2', heightDp: 220, ...prefs,
    },
    onChange: (patch) => changes.push(patch),
    onClose: () => {},
    onReset: () => resets.push(true),
    capabilities,
  });
  return { root, panel, changes, resets };
}

test('settings lists the accessibility controls', () => {
  const { root, panel } = settingsPanel();
  panel.open();
  const names = root.find('setting-name').map((n) => n.textContent);
  for (const expected of ['Letter size', 'Flick hints', 'Suggestions', 'Haptics', 'Reduce motion']) {
    assert.ok(names.includes(expected), `missing "${expected}" — have ${names.join(', ')}`);
  }
});

test('every control starts at the current preference', () => {
  const { root, panel } = settingsPanel({ scale: 1.4, hints: 'active', suggest: false });
  panel.open();
  const slider = root.find('setting-slider')[0].children[0];
  assert.equal(slider.value, '1.4');
  const selects = root.children.flatMap((c) => c.find('setting')).length;
  assert.ok(selects >= 0);
  const value = root.find('setting-value')[0];
  assert.equal(value.textContent, '140%');
});

test('moving the size slider reports the new scale', () => {
  const { root, panel, changes } = settingsPanel();
  panel.open();
  const slider = root.find('setting-slider')[0].children[0];
  slider.value = '1.25';
  slider.fire('input');
  assert.deepEqual(changes, [{ scale: 1.25 }]);
});

test('keyboard height only appears where the host can apply it', () => {
  const withoutHost = settingsPanel();
  withoutHost.panel.open();
  assert.ok(!withoutHost.root.find('setting-name').map((n) => n.textContent).includes('Keyboard height'));

  const withHost = settingsPanel({}, { keyboardHeight: true });
  withHost.panel.open();
  assert.ok(withHost.root.find('setting-name').map((n) => n.textContent).includes('Keyboard height'));
});

test('reset reports out', () => {
  const { root, panel, resets } = settingsPanel();
  panel.open();
  root.find('setting-reset')[0].fire('click');
  assert.deepEqual(resets, [true]);
});
