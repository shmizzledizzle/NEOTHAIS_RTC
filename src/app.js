/**
 * NEOTHAIS RTC — web prototype host (spec §7.4)
 *
 * Binds pointer input to the engine, and the engine's event stream to the renderer,
 * editor and haptics. This is the only module that touches the browser's input APIs, so
 * it is also the whole of what a native port has to replace: an Android
 * `InputMethodService` or iOS `UIInputViewController` would swap this file for a platform
 * shim and keep engine.js / layout.js / geometry.js verbatim.
 */

import { loadLayout, auditCoverage } from './layout.js';
import { RTCInputProcessor } from './engine.js';
import { Renderer, tokenLabel } from './renderer.js';
import { Editor } from './editor.js';
import { Haptics } from './haptics.js';
import { resolveZone, screenFlickDirection } from './geometry.js';

/**
 * Where committed text goes.
 *
 * In the browser demo it is the on-page editor. Running as an Android system keyboard,
 * `window.NeothaisBridge` is injected by the host and the same events are turned into
 * InputConnection calls instead. The engine neither knows nor cares which is present.
 */
function createSink(editor, bridge) {
  if (!bridge) {
    return {
      ime: false,
      commit: (text) => editor.insert(text),
      command: (name) => editor.command(name),
    };
  }
  return {
    ime: true,
    commit: (text) => bridge.commitText(text),
    command: (name) => {
      if (name === 'SPACE') bridge.commitText(' ');
      else if (name === 'TAB') bridge.commitText('\t');
      else if (name === 'BACKSPACE') bridge.deleteBackward();
      else if (name === 'ENTER') bridge.sendEnter();
    },
  };
}

const LAYOUTS = [
  { file: './neothais_layout_v2.json', label: 'V2 · collision-free' },
  { file: './neothais_layout.json', label: 'V1 · spec literal' },
];

class App {
  constructor(dom) {
    this.dom = dom;
    this.renderer = new Renderer({ root: dom.keyboard });
    this.editor = new Editor({ textEl: dom.text, statsEl: dom.stats });
    this.bridge = window.NeothaisBridge ?? null;
    this.sink = createSink(this.editor, this.bridge);
    this.haptics = new Haptics({ enabled: true });
    this.engine = null;
    this.layout = null;
    this.pointerId = null;
    this.pollHandle = null;
  }

  async load(file) {
    this.layout = await loadLayout(file);
    this.engine = new RTCInputProcessor(this.layout);
    const arcs = this.renderer.setLayout(this.layout);
    this.engine.setViewport(this.renderer.viewport);
    this.engine.setArcs(arcs);
    this.#publishArcHeight(arcs);
    this.#reportLayout();
  }

  #reportLayout() {
    const audit = auditCoverage(this.layout);
    const bits = [
      `${this.layout.name} v${this.layout.version}`,
      `${this.layout.zones.length} zones`,
      `${this.layout.chords.length} chords`,
      audit.complete ? 'alphabet complete' : `MISSING: ${audit.missing.join('')}`,
    ];
    this.dom.layoutInfo.textContent = bits.join(' · ');
    this.dom.layoutInfo.dataset.ok = audit.complete ? 'true' : 'false';
  }

  resize() {
    if (!this.engine) return;
    const arcs = this.renderer.resize();
    this.engine.setViewport(this.renderer.viewport);
    this.engine.setArcs(arcs);
    this.#publishArcHeight(arcs);
  }

  /**
   * Tell the stylesheet how much room the arc field actually occupies, measured from the
   * bottom of the surface up to the highest point of either arc. The content above then
   * reserves exactly that much. A guessed percentage leaves the stats row under the glass
   * on some screen sizes, because the origins sit at 0.92H while the radius scales with W.
   */
  #publishArcHeight(arcs) {
    const top = Math.min(...arcs.map((a) => a.origin.y - a.rMax));
    const field = Math.round(this.renderer.viewport.h - top + 14);
    document.documentElement.style.setProperty('--rtc-arc-height', `${field}px`);
  }

  /**
   * Called by the Android host when focus moves to a different text field. A shift armed
   * in one field should not leak into the next, and any open symbol wheel is stale.
   */
  resetForNewField() {
    if (!this.engine) return;
    this.handle(this.engine.dismissWheel());
    this.engine.shiftNext = false;
    this.engine.capsLock = false;
    this.handle([{ type: 'modifier', shiftNext: false, capsLock: false }]);
  }

  // ---------------------------------------------------------------- pointer plumbing

  /** Pointer position relative to the keyboard surface. */
  #local(event) {
    const rect = this.dom.keyboard.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  onPointerDown(event) {
    if (!this.engine || this.pointerId !== null) return;
    const { x, y } = this.#local(event);

    // Ignore touches nowhere near the arcs so the page stays scrollable/selectable.
    if (!this.engine.stickyWheel && !resolveZone(x, y, this.engine.arcs, { mode: 'down' })) return;

    event.preventDefault();
    this.pointerId = event.pointerId;
    // Capture keeps a fast thumb from losing the stroke when it leaves the element.
    // Synthetic pointers (tests, automation) have no capture target, hence the guard.
    try {
      this.dom.keyboard.setPointerCapture(event.pointerId);
    } catch {
      /* not capturable — move/up still arrive on the element itself */
    }
    this.origin = { x, y };
    this.handle(this.engine.onTouchDown(x, y, event.timeStamp));
    this.renderer.addTrailPoint(x, y);
    this.#startPolling();
  }

  onPointerMove(event) {
    if (this.pointerId !== event.pointerId) return;
    event.preventDefault();
    const { x, y } = this.#local(event);
    this.handle(this.engine.onTouchMove(x, y, event.timeStamp));
    this.renderer.addTrailPoint(x, y);

    // Live flick hint: show which mapping the current displacement would fire.
    if (this.engine.state === 'TRACKING' && this.engine.touch) {
      const t = this.engine.touch;
      const dx = x - t.x0;
      const dy = y - t.y0;
      const armed =
        Math.hypot(dx, dy) > this.layout.settings.flickThresholdPx
          ? screenFlickDirection(dx, dy)
          : null;
      this.renderer.previewFlick(t.zone.id, armed);
    }
  }

  onPointerUp(event) {
    if (this.pointerId !== event.pointerId) return;
    event.preventDefault();
    const { x, y } = this.#local(event);
    const zoneId = this.engine.touch?.zone?.id ?? null;
    this.pointerId = null;
    this.#stopPolling();
    this.handle(this.engine.onTouchUp(x, y, event.timeStamp), zoneId);
    this.renderer.previewFlick(null, null);
    this.renderer.clearTrail();
  }

  onPointerCancel(event) {
    if (this.pointerId !== event.pointerId) return;
    this.pointerId = null;
    this.#stopPolling();
    this.handle(this.engine.onTouchCancel());
    this.renderer.previewFlick(null, null);
    this.renderer.clearTrail();
  }

  /**
   * The long-press overlay (§4.3) is the one gesture that fires without any further
   * input, so it needs a clock. One timer at the threshold is enough: the engine's
   * `poll` re-checks that the thumb never moved, and if it has, this is a no-op. A
   * per-frame loop would burn a rAF callback for the length of every single keystroke.
   */
  #startPolling() {
    this.#stopPolling();
    this.pollHandle = setTimeout(() => {
      this.pollHandle = null;
      if (this.pointerId === null) return;
      this.handle(this.engine.poll(performance.now()));
    }, this.layout.settings.longPressMs);
  }

  #stopPolling() {
    if (this.pollHandle !== null) clearTimeout(this.pollHandle);
    this.pollHandle = null;
  }

  // ---------------------------------------------------------------- event handling

  /**
   * Apply one batch of engine events.
   * @param {Array<object>} events
   * @param {string|null} sourceZone zone the gesture started in, for commit feedback
   */
  handle(events, sourceZone = null) {
    for (const e of events) {
      switch (e.type) {
        case 'commit':
          this.editor.stats.gestures += 1;
          if (e.source === 'chord' || e.source === 'slide') this.editor.stats.chords += 1;
          this.sink.commit(e.text);
          this.renderer.pulse(sourceZone ?? this.engine.touch?.zone?.id, e.source === 'chord' ? 'chord' : 'commit');
          break;

        case 'command':
          this.editor.stats.gestures += 1;
          this.sink.command(e.name);
          this.renderer.pulse(sourceZone, 'commit');
          break;

        case 'modifier': {
          const label = e.capsLock ? 'CAPS' : e.shiftNext ? 'Shift' : '';
          const state = e.capsLock ? 'caps' : e.shiftNext ? 'shift' : 'off';
          this.dom.modifier.dataset.state = state;
          this.dom.modifier.textContent = label;
          if (this.dom.imeMod) {
            this.dom.imeMod.dataset.state = state;
            this.dom.imeMod.textContent = label;
          }
          break;
        }

        case 'zone':
          this.renderer.setActive(e.phase === 'enter' ? e.zoneId : null);
          break;

        case 'wheel':
          if (e.phase === 'open') this.renderer.openWheel(e.wheel);
          else if (e.phase === 'preview') this.renderer.previewWheelItem(e.preview);
          else this.renderer.closeWheel();
          break;

        case 'haptic':
          this.haptics.fire(e.kind);
          break;

        case 'reject':
          if (e.reason !== 'outside-arcs') {
            this.editor.stats.rejects += 1;
            this.editor.stats.gestures += 1;
            if (sourceZone) this.renderer.pulse(sourceZone, 'reject');
            this.editor.render();
          }
          break;

        default:
          break;
      }
    }
  }
}

// -------------------------------------------------------------------- bootstrap

function buildCheatSheet(layout) {
  const rows = layout.zones
    .map((z) => {
      const flicks = ['up', 'right', 'down', 'left']
        .map((dir) => {
          const m = z.flicks[dir];
          const arrow = { up: '↑', right: '→', down: '↓', left: '←' }[dir];
          return m ? `<span class="cs-flick">${arrow}<b>${tokenLabel(m.token)}</b></span>` : '';
        })
        .join('');
      return `<tr><th>${z.id}</th><td class="cs-tap">${z.tap.toUpperCase()}</td><td>${flicks}</td></tr>`;
    })
    .join('');
  const chords = layout.chords
    .map((c) => `<span class="cs-chord">${c.sequence.join('→')}<b>${c.output}</b></span>`)
    .join('');
  return `<table class="cheat"><tbody>${rows}</tbody></table><div class="cs-chords">${chords}</div>`;
}

async function main() {
  const dom = {
    keyboard: document.getElementById('keyboard'),
    text: document.getElementById('text'),
    stats: document.getElementById('stats'),
    layoutInfo: document.getElementById('layout-info'),
    modifier: document.getElementById('modifier'),
    layoutSelect: document.getElementById('layout-select'),
    cheatSheet: document.getElementById('cheat-sheet'),
    imeBar: document.getElementById('ime-bar'),
    imeMod: document.getElementById('ime-mod'),
    imeSwitch: document.getElementById('ime-switch'),
  };

  const app = new App(dom);

  // As a system keyboard there is no room (and no need) for the demo chrome; the arcs
  // become the whole surface.
  if (app.sink.ime) {
    document.body.classList.add('ime-mode');
    if (dom.imeBar) dom.imeBar.hidden = false;
    if (dom.imeSwitch) {
      dom.imeSwitch.hidden = false;
      dom.imeSwitch.addEventListener('click', () => app.bridge.showKeyboardPicker());
    }
  }

  for (const { file, label } of LAYOUTS) {
    const opt = document.createElement('option');
    opt.value = file;
    opt.textContent = label;
    dom.layoutSelect.append(opt);
  }

  const activate = async (file) => {
    try {
      await app.load(file);
      dom.cheatSheet.innerHTML = buildCheatSheet(app.layout);
    } catch (err) {
      dom.layoutInfo.textContent = `Layout failed to load: ${err.message}`;
      dom.layoutInfo.dataset.ok = 'false';
      throw err;
    }
  };

  await activate(LAYOUTS[0].file);

  dom.layoutSelect.addEventListener('change', () => activate(dom.layoutSelect.value));

  const kb = dom.keyboard;
  kb.addEventListener('pointerdown', (e) => app.onPointerDown(e));
  kb.addEventListener('pointermove', (e) => app.onPointerMove(e));
  kb.addEventListener('pointerup', (e) => app.onPointerUp(e));
  kb.addEventListener('pointercancel', (e) => app.onPointerCancel(e));
  // A stray context menu mid-chord would swallow the pointerup and wedge the gesture.
  kb.addEventListener('contextmenu', (e) => e.preventDefault());

  document.getElementById('clear').addEventListener('click', () => app.editor.clear());
  document.getElementById('toggle-hints').addEventListener('change', (e) => {
    app.renderer.setHintsVisible(e.target.checked);
  });
  document.getElementById('toggle-frost').addEventListener('change', (e) => {
    app.renderer.setFrostEnabled(e.target.checked);
  });
  document.getElementById('toggle-haptics').addEventListener('change', (e) => {
    app.haptics.enabled = e.target.checked;
  });

  const ro = new ResizeObserver(() => app.resize());
  ro.observe(kb);
  window.addEventListener('orientationchange', () => setTimeout(() => app.resize(), 120));

  // Expose for console poking and for the browser smoke test.
  window.__rtc = app;
}

main().catch((err) => {
  console.error('[NEOTHAIS] fatal', err);
});
