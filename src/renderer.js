/**
 * NEOTHAIS RTC — renderer (spec §6)
 *
 * Four stacked layers, each with exactly one job:
 *
 *   1. `.rtc-frost`  — one div per arc, clipped to the annulus with `clip-path` so CSS
 *      `backdrop-filter` can do real frosted glass. SVG cannot be reliably backdrop-
 *      filtered, and canvas cannot at all, so the glass has to live in DOM.
 *   2. `<svg>`       — sector outlines, primary glyphs, flick hints, the active-zone
 *      highlight. Vector, so it stays crisp and needs no redraw loop.
 *   3. `<canvas>`    — the illuminated stroke trail (§6.2), the one thing that genuinely
 *      wants per-frame pixel work.
 *   4. `.rtc-wheel`  — the radial symbol pop-out (§4.3).
 *
 * Pointer events are not bound here; the host binds them once on the root and feeds the
 * engine. The renderer only ever reacts.
 */

import {
  sectorPath,
  sectorCentroid,
  computeArcs,
  wheelItemPosition,
  hintPosition,
  zoneVisual,
} from './geometry.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Glyphs for non-literal tokens, so a flick hint reads at 9px. */
const TOKEN_GLYPHS = {
  SHIFT: '⇧',
  CAPS: '⇪',
  SPACE: '␣',
  BACKSPACE: '⌫',
  ENTER: '⏎',
  TAB: '⇥',
  NUM_LAYER: '123',
  PUNCT: '.,?',
};

/** Where a flick hint sits relative to its zone centre, in screen space. */
const HINT_OFFSET = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

function svg(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

export function tokenLabel(token) {
  return TOKEN_GLYPHS[token] ?? token;
}

export class Renderer {
  /**
   * @param {{root: HTMLElement}} opts `root` must be positioned (relative/absolute).
   */
  constructor({ root }) {
    this.root = root;
    this.layout = null;
    this.arcs = [];
    this.viewport = { w: 0, h: 0 };
    this.activeZoneId = null;
    this.trail = [];
    this.wheel = null;
    this.wheelPreview = null;
    this.frameHandle = null;
    this.scale = 1;
    this.hintMode = 'all';

    root.classList.add('rtc-root');
    root.innerHTML = '';

    this.frostLayer = document.createElement('div');
    this.frostLayer.className = 'rtc-layer rtc-frost-layer';
    root.append(this.frostLayer);

    this.svg = svg('svg', { class: 'rtc-layer rtc-svg' });
    root.append(this.svg);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'rtc-layer rtc-canvas';
    root.append(this.canvas);

    this.wheelLayer = document.createElement('div');
    this.wheelLayer.className = 'rtc-layer rtc-wheel-layer';
    root.append(this.wheelLayer);

    this.ctx = this.canvas.getContext('2d');
    this.zoneNodes = new Map(); // zoneId -> {sector, glyph, hints:Map<dir, el>}
  }

  setLayout(layout) {
    this.layout = layout;
    return this.resize();
  }

  /** Recompute geometry for the current root size and rebuild the vector layers. */
  resize() {
    if (!this.layout) return [];
    const rect = this.root.getBoundingClientRect();
    this.viewport = { w: Math.round(rect.width), h: Math.round(rect.height) };
    this.arcs = computeArcs(this.viewport, this.layout.settings, this.layout.zones);

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.canvas.width = Math.round(this.viewport.w * dpr);
    this.canvas.height = Math.round(this.viewport.h * dpr);
    this.canvas.style.width = `${this.viewport.w}px`;
    this.canvas.style.height = `${this.viewport.h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this.svg.setAttribute('viewBox', `0 0 ${this.viewport.w} ${this.viewport.h}`);
    this.#applyTypeScale();
    this.#buildFrost();
    this.#buildVector();
    return this.arcs;
  }

  /**
   * Size the lettering from the arc band rather than fixing it in px.
   *
   * Fixed 9px hints are legible on a desktop screenshot and not on a phone, where the band
   * is twice as thick and the pixels are half the size. Tying both sizes to the band keeps
   * the proportions right at any surface size, and `scale` is the user's own multiplier on
   * top.
   */
  #applyTypeScale() {
    const band = this.arcs.length ? this.arcs[0].band : 60;
    // Showing all 32 hints at once means the primary has to give up room; showing one
    // zone's four means it does not.
    const glyphFrac = this.hintMode === 'all' ? 0.29 : 0.38;
    const glyph = clamp(band * glyphFrac, 15, 38) * this.scale;
    const hint = clamp(band * 0.22, 11, 24) * this.scale;
    this.root.style.setProperty('--rtc-glyph-size', `${glyph.toFixed(1)}px`);
    this.root.style.setProperty('--rtc-hint-size', `${hint.toFixed(1)}px`);
    this.root.style.setProperty('--rtc-wheel-size', `${clamp(band * 0.26, 12, 26).toFixed(1)}px`);
  }

  /** User-facing zoom on the lettering. */
  setScale(scale) {
    this.scale = clamp(scale, 0.7, 2);
    if (this.layout) this.resize();
  }

  #buildFrost() {
    this.frostLayer.innerHTML = '';
    for (const arc of this.arcs) {
      const el = document.createElement('div');
      el.className = 'rtc-frost';
      el.dataset.side = arc.side;
      // One clip per arc, not per zone: eight simultaneous backdrop-filters is a lot of
      // compositing work for a phone, and the dividers are drawn in SVG anyway.
      el.style.clipPath = `path('${sectorPath(arc.origin, arc.rMin, arc.rMax, arc.a0, arc.a1)}')`;
      this.frostLayer.append(el);
    }
  }

  #buildVector() {
    this.svg.innerHTML = '';
    this.zoneNodes.clear();

    const defs = svg('defs');
    for (const arc of this.arcs) {
      // Light rakes across each arc from its thumb origin outward.
      const grad = svg('radialGradient', {
        id: `rtc-glow-${arc.side}`,
        gradientUnits: 'userSpaceOnUse',
        cx: arc.origin.x,
        cy: arc.origin.y,
        r: arc.rMax,
      });
      grad.append(svg('stop', { offset: '0.35', 'stop-color': 'var(--rtc-arc-inner)' }));
      grad.append(svg('stop', { offset: '1', 'stop-color': 'var(--rtc-arc-outer)' }));
      defs.append(grad);
    }
    this.svg.append(defs);

    const sectors = svg('g', { class: 'rtc-sectors' });
    const labels = svg('g', { class: 'rtc-labels' });
    this.activeHighlight = svg('path', { class: 'rtc-active', d: '' });

    for (const arc of this.arcs) {
      for (const zone of arc.zones) {
        // Drawn narrower than it is touched, so each key reads as its own.
        const v = zoneVisual(arc, zone);
        const d = sectorPath(arc.origin, v.rMin, v.rMax, v.a0, v.a1);
        const sector = svg('path', {
          class: 'rtc-sector',
          d,
          fill: `url(#rtc-glow-${arc.side})`,
          'data-zone': zone.id,
        });
        sectors.append(sector);

        const c = sectorCentroid(arc.origin, v.rMin, v.rMax, v.a0, v.a1);
        const glyph = svg('text', {
          class: 'rtc-glyph',
          x: c.x,
          y: c.y,
          'data-zone': zone.id,
        });
        glyph.textContent = zone.tap.toUpperCase();
        labels.append(glyph);

        const hints = new Map();
        for (const dir of Object.keys(HINT_OFFSET)) {
          const mapping = zone.flicks[dir];
          if (!mapping) continue;
          // Placement is geometry, not styling — see geometry.hintSpread for why it is
          // budgeted per direction rather than shared.
          const at = hintPosition(arc, zone, dir, this.scale, {
            confined: this.hintMode === 'all',
          });
          const hint = svg('text', {
            class: 'rtc-hint',
            x: at.x,
            y: at.y,
            'data-zone': zone.id,
            'data-dir': dir,
          });
          hint.textContent = tokenLabel(mapping.token);
          labels.append(hint);
          hints.set(dir, hint);
        }

        this.zoneNodes.set(zone.id, { sector, glyph, hints, zone, arc });
      }
    }

    this.svg.append(sectors, this.activeHighlight, labels);
    this.setActive(this.activeZoneId);
  }

  /** Grow the active sector by 5% and light it up (§6.2). */
  setActive(zoneId) {
    for (const [id, node] of this.zoneNodes) {
      node.sector.classList.toggle('is-active', id === zoneId);
      node.glyph.classList.toggle('is-active', id === zoneId);
      for (const hint of node.hints.values()) hint.classList.toggle('is-active', id === zoneId);
    }

    this.activeZoneId = zoneId;
    const node = zoneId ? this.zoneNodes.get(zoneId) : null;
    if (!node) {
      this.activeHighlight.setAttribute('d', '');
      this.activeHighlight.classList.remove('is-visible');
      return;
    }
    const { arc, zone } = node;
    const v = zoneVisual(arc, zone);
    this.activeHighlight.setAttribute(
      'd',
      sectorPath(arc.origin, v.rMin * 1.04, v.rMax * 1.04, v.a0, v.a1),
    );
    this.activeHighlight.classList.add('is-visible');
  }

  /** Briefly pulse a zone — used when a gesture actually commits something. */
  pulse(zoneId, kind = 'commit') {
    const node = this.zoneNodes.get(zoneId);
    if (!node) return;
    node.sector.classList.remove('is-commit', 'is-chord', 'is-reject');
    // Force a reflow so the animation restarts even on repeated keystrokes.
    void node.sector.getBoundingClientRect();
    node.sector.classList.add(`is-${kind}`);
    setTimeout(() => node.sector.classList.remove(`is-${kind}`), 260);
  }

  /** Highlight the flick hint the current stroke direction would trigger. */
  previewFlick(zoneId, dir) {
    for (const node of this.zoneNodes.values()) {
      for (const [d, hint] of node.hints) {
        hint.classList.toggle('is-armed', node.zone.id === zoneId && d === dir);
      }
    }
  }

  // ------------------------------------------------------------------ trail

  addTrailPoint(x, y) {
    this.trail.push({ x, y, t: performance.now() });
    this.#requestFrame();
  }

  clearTrail() {
    this.trail = [];
    this.#requestFrame();
  }

  #requestFrame() {
    if (this.frameHandle !== null) return;
    this.frameHandle = requestAnimationFrame(() => {
      this.frameHandle = null;
      this.#drawTrail();
    });
  }

  #drawTrail() {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.viewport.w, this.viewport.h);

    const now = performance.now();
    const life = 320;
    this.trail = this.trail.filter((p) => now - p.t < life);
    if (this.trail.length < 2) {
      if (this.trail.length) this.#requestFrame();
      return;
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 1; i < this.trail.length; i += 1) {
      const a = this.trail[i - 1];
      const b = this.trail[i];
      const age = (now - b.t) / life;
      const fade = Math.max(0, 1 - age);
      const grad = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      grad.addColorStop(0, `rgba(125, 233, 255, ${0.10 * fade})`);
      grad.addColorStop(1, `rgba(190, 246, 255, ${0.62 * fade})`);
      ctx.strokeStyle = grad;
      ctx.lineWidth = 2 + 7 * fade;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    this.#requestFrame();
  }

  // ------------------------------------------------------------------ symbol wheel

  openWheel(wheel) {
    this.wheel = wheel;
    this.wheelPreview = null;
    this.wheelLayer.innerHTML = '';

    const holder = document.createElement('div');
    holder.className = 'rtc-wheel';

    const wsvg = svg('svg', { class: 'rtc-wheel-svg', viewBox: `0 0 ${this.viewport.w} ${this.viewport.h}` });
    for (let ring = 0; ring < wheel.rings.length; ring += 1) {
      const g = wheel.rings[ring];
      const step = wheel.span / g.items.length;
      for (let i = 0; i < g.items.length; i += 1) {
        const a0 = wheel.baseAngle - wheel.span / 2 + step * i;
        const cell = svg('path', {
          class: 'rtc-wheel-cell',
          d: sectorPath(wheel.center, g.rInner, g.rOuter, a0, a0 + step),
          'data-ring': ring,
          'data-index': i,
        });
        wsvg.append(cell);

        const pos = wheelItemPosition(wheel, ring, i);
        const label = svg('text', { class: 'rtc-wheel-label', x: pos.x, y: pos.y });
        label.textContent = g.items[i];
        wsvg.append(label);
      }
    }
    const hub = svg('circle', {
      class: 'rtc-wheel-hub',
      cx: wheel.center.x,
      cy: wheel.center.y,
      r: wheel.deadZoneR,
    });
    wsvg.append(hub);

    holder.append(wsvg);
    this.wheelLayer.append(holder);
    this.wheelLayer.classList.add('is-open');
  }

  previewWheelItem(picked) {
    this.wheelPreview = picked;
    for (const cell of this.wheelLayer.querySelectorAll('.rtc-wheel-cell')) {
      const on =
        picked &&
        Number(cell.dataset.ring) === picked.ring &&
        Number(cell.dataset.index) === picked.index;
      cell.classList.toggle('is-armed', Boolean(on));
    }
  }

  closeWheel() {
    this.wheel = null;
    this.wheelPreview = null;
    this.wheelLayer.classList.remove('is-open');
    this.wheelLayer.innerHTML = '';
  }

  /**
   * How much of the flick map to show.
   *
   * A zone is only about 43x70 px, and a legible primary glyph plus four legible hints
   * simply do not both fit — the arcs are already at their geometric maximum width, capped
   * so the two of them cannot overlap. So rather than shrink everything to fit, `active`
   * shows the four hints only for the zone under the thumb, at full size, with the primary
   * letter dimmed out of the way. That is the mode to use once the primaries are learned.
   *
   * @param {'all'|'active'|'off'} mode
   */
  setHintMode(mode) {
    const changed = this.hintMode !== mode;
    this.hintMode = mode;
    this.root.classList.toggle('rtc-hints-off', mode === 'off');
    this.root.classList.toggle('rtc-hints-active', mode === 'active');
    // Mode changes where the hints go, not just whether they show: showing one zone's set
    // at a time frees them from the wedge boundary.
    if (changed && this.layout) this.resize();
  }

  setFrostEnabled(enabled) {
    this.root.classList.toggle('rtc-no-frost', !enabled);
  }
}
