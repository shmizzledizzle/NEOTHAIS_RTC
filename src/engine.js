/**
 * NEOTHAIS RTC — gesture engine (spec §4, §5.2, §7.3)
 *
 * A port of the spec's `RTCInputProcessor` with three deliberate corrections, all of
 * which exist because the spec's literal state machine leaves reachable gestures that
 * emit nothing. See IMPLEMENTATION_NOTES.md for the full rationale.
 *
 *   1. CHORD vs FLICK is decided by motion *shape*, not evaluation order. The spec checks
 *      "did I visit 2+ zones?" before checking for a flick — but zones are angular
 *      sectors, so an ordinary flick out of L1 clips L2 on the way and gets swallowed by
 *      the L1>L2 chord. Here, travel along the arc (tangential: large dTheta, small dr)
 *      is a chord; travel off the arc (radial) is a flick.
 *   2. Classification is gapless. The spec's tap branch requires dt < 150ms, so a
 *      deliberate slow press releases into `InputEvent.None()` — a dead keystroke. Since
 *      a genuine long press is already intercepted at 350ms by the symbol wheel, any
 *      remaining low-displacement release is unambiguously a tap.
 *   3. Flicks are not time-limited by default. A slow drag off the arc has no other
 *      possible meaning, so gating it on dt < 220ms only manufactures failures.
 *      `flick_timeout_ms` restores the spec's behaviour if you want it.
 *
 * The engine is pure logic: no DOM, no timers, no audio/haptic calls. It consumes
 * timestamped pointer samples and returns event objects; the host decides what those
 * mean. That makes every gesture in the spec reproducible in a unit test.
 */

import {
  toPolar,
  resolveZone,
  screenFlickDirection,
  angleDelta,
  buildWheel,
  resolveWheelItem,
} from './geometry.js';
import { chordKey } from './layout.js';

/** @typedef {'commit'|'command'|'modifier'|'haptic'|'zone'|'trail'|'wheel'|'reject'} EventType */

const ev = {
  commit: (text, source, via) => ({ type: 'commit', text, source, via }),
  command: (name, via) => ({ type: 'command', name, via }),
  repeat: (phase) => ({ type: 'repeat', phase }),
  modifier: (shiftNext, capsLock) => ({ type: 'modifier', shiftNext, capsLock }),
  haptic: (kind) => ({ type: 'haptic', kind }),
  zone: (phase, zoneId) => ({ type: 'zone', phase, zoneId }),
  wheel: (phase, wheel, preview = null) => ({ type: 'wheel', phase, wheel, preview }),
  reject: (reason) => ({ type: 'reject', reason }),
};

export class RTCInputProcessor {
  /**
   * @param {object} layout normalised model from `parseLayout`
   */
  constructor(layout) {
    this.layout = layout;
    this.s = layout.settings;
    this.arcs = [];
    this.reset();
  }

  /**
   * Change how readily a swipe counts as a flick. See `SENSITIVITY` in layout.js for why
   * this is a setting and not a constant.
   */
  setSensitivity(preset) {
    if (!preset) return;
    for (const key of ['flickThresholdPx', 'flickCertainPx', 'flickMinVelocity']) {
      if (preset[key] !== undefined) this.s[key] = preset[key];
    }
  }

  /** Install the current pixel geometry. Call on load and on every resize. */
  setArcs(arcs) {
    this.arcs = arcs;
    // Geometry changed underneath an in-flight gesture; abandoning it is the only safe move.
    if (this.touch) this.cancel();
  }

  reset() {
    /** @type {'IDLE'|'TRACKING'|'WHEEL'|'REPEAT'|'CONSUMED'} */
    this.state = 'IDLE';
    this.touch = null;
    this.stickyWheel = null;
    this.shiftNext = false;
    this.capsLock = false;
    this.lastTap = null;
    this.viewport = { w: 0, h: 0 };
  }

  setViewport(viewport) {
    this.viewport = viewport;
  }

  /** Abandon the in-flight gesture without emitting input. */
  cancel() {
    const events = [];
    if (this.touch?.zone) events.push(ev.zone('exit', this.touch.zone.id));
    if (this.state === 'WHEEL') events.push(ev.wheel('close', null));
    if (this.state === 'REPEAT') events.push(ev.repeat('stop'));
    this.touch = null;
    this.state = 'IDLE';
    return events;
  }

  // ---------------------------------------------------------------- touch lifecycle

  /** @returns {Array<object>} events */
  onTouchDown(x, y, t) {
    const events = [];

    // A sticky wheel (opened by a PUNCT/NUM_LAYER flick) claims the next touch outright.
    if (this.stickyWheel) {
      this.touch = this.#beginTouch(x, y, t, { wheel: this.stickyWheel });
      this.state = 'WHEEL';
      const preview = resolveWheelItem(x, y, this.stickyWheel);
      return [ev.wheel('preview', this.stickyWheel, preview)];
    }

    const hit = resolveZone(x, y, this.arcs, { mode: 'down' });
    if (!hit) {
      this.touch = null;
      this.state = 'IDLE';
      return [ev.reject('outside-arcs')];
    }

    const { zone, arc, polar } = hit;
    this.touch = this.#beginTouch(x, y, t, { zone, arc, polar });
    this.state = 'TRACKING';

    // Double-tap on any zone = SHIFT_NEXT (spec §4.3), off by default.
    //
    // The rule cannot be made to work: it claims the *start* of a gesture, so it swallows
    // any stroke that begins on the zone you just tapped. That breaks double letters
    // ("see", "letter", "all" — the second e/t/l becomes a modifier instead of a letter)
    // and it breaks tapping "a" then chording away from L1. Shift already has a dedicated
    // gesture (L1 flick-left), so the safe default is off. Set `double_tap_shift: true` to
    // get the spec's literal behaviour back.
    if (
      this.s.doubleTapShift &&
      this.lastTap &&
      this.lastTap.zoneId === zone.id &&
      t - this.lastTap.t <= this.s.doubleTapMs
    ) {
      this.lastTap = null;
      this.touch.consumed = true;
      this.state = 'CONSUMED';
      events.push(...this.#applyShiftToken());
      events.push(ev.haptic('selection'));
      return events;
    }

    events.push(ev.zone('enter', zone.id));
    events.push(ev.haptic('light'));
    return events;
  }

  /**
   * Every field a live touch can have, always present.
   *
   * There were two of these once — one for a zone press and a shorter one for a touch that
   * lands on an already-open symbol wheel — and the short one was missing `movedFrom`. The
   * first drag across the wheel then threw on `movedFrom.x`, so opening the punctuation or
   * number layer and moving a finger crashed the keyboard. One shape, one place.
   */
  #beginTouch(x, y, t, { zone = null, arc = null, polar = null, wheel = null }) {
    return {
      x0: x,
      y0: y,
      t0: t,
      polar0: polar,
      zone,
      arc,
      wheel,
      last: { x, y, t },
      // Each node records where and when the thumb entered that zone, so a chord can be
      // measured from the boundary rather than from touch-down.
      path: zone ? [{ zone, t, x, y }] : [],
      consumed: false,
      repeat: null,
      diag: null,
      // When the thumb last actually moved. Holding still is what separates a
      // flick-and-hold from a sweep that happens to be passing through.
      movedAt: t,
      movedFrom: { x, y },
    };
  }

  /** @returns {Array<object>} events */
  onTouchMove(x, y, t) {
    if (!this.touch) return [];
    if (Math.hypot(x - this.touch.movedFrom.x, y - this.touch.movedFrom.y) > 4) {
      this.touch.movedAt = t;
      this.touch.movedFrom = { x, y };
    }
    this.touch.last = { x, y, t };

    if (this.state === 'WHEEL') {
      const preview = resolveWheelItem(x, y, this.touch.wheel);
      return [ev.wheel('preview', this.touch.wheel, preview)];
    }
    if (this.state !== 'TRACKING') return [];

    const events = [];
    const hit = resolveZone(x, y, this.arcs, { mode: 'drag' });
    const tail = this.touch.path[this.touch.path.length - 1];

    // Only same-arc transitions extend a chord path: no gesture in the spec crosses from
    // one thumb to the other in a single stroke.
    if (hit && hit.arc.side === this.touch.arc.side && hit.zone.id !== tail.zone.id) {
      this.touch.path.push({ zone: hit.zone, t, x, y });
      events.push(ev.zone('enter', hit.zone.id));
      events.push(ev.haptic('selection'));
    }

    return events;
  }

  /**
   * Drive time-based gestures (the 350ms long-press overlay). Host should call this from
   * a rAF/interval loop while a touch is down; it is idempotent.
   * @returns {Array<object>} events
   */
  poll(t) {
    if (this.state === 'REPEAT') return this.#pollRepeat(t);
    if (this.state !== 'TRACKING' || !this.touch) return [];

    const armed = this.#tryArmRepeat(t);
    if (armed) return armed;
    if (this.touch.consumed) return [];

    const { x, y } = this.touch.last;
    const dist = Math.hypot(x - this.touch.x0, y - this.touch.y0);
    const stationary = dist <= this.s.flickThresholdPx && this.touch.path.length === 1;
    if (!stationary || t - this.touch.t0 < this.s.longPressMs) return [];

    const layerSpec = this.layout.layers.NUM_LAYER;
    const wheel = buildWheel(this.touch.zone, this.touch.arc, layerSpec, this.viewport);
    this.touch.wheel = wheel;
    this.state = 'WHEEL';
    return [ev.haptic('heavy'), ev.wheel('open', wheel), ev.wheel('preview', wheel, null)];
  }

  /**
   * Arm auto-repeat for a flick that is being held — swipe on H and keep holding to carry on
   * deleting.
   *
   * The trigger is *stillness*, not direction: displacement past the flick threshold, and
   * the thumb parked for `repeat_delay_ms`. That is what separates a hold from a sweep,
   * which is continuously moving and so never satisfies it. An earlier version demanded the
   * flick be radial at its zone, on the theory that only a radial flick could not be
   * confused with a chord — but backspace's natural gesture is an *inward* swipe on H, which
   * runs straight along the arc, so the one gesture people reach for was the one that would
   * not repeat.
   *
   * The trade: pausing midway through a genuine chord sweep for a third of a second resolves
   * as the repeat instead of the chord. A sweep does not normally pause.
   */
  #tryArmRepeat(t) {
    const touch = this.touch;
    if (touch.repeat || touch.consumed || this.s.repeatableCommands.length === 0) return null;

    const { x, y } = touch.last;
    const dx = x - touch.x0;
    const dy = y - touch.y0;
    const dist = Math.hypot(dx, dy);
    if (dist <= this.s.flickThresholdPx) return null;
    if (t - touch.movedAt < this.s.repeatDelayMs) return null;

    const dir = screenFlickDirection(dx, dy);
    const mapping = touch.zone.flicks[dir];
    if (!mapping || mapping.kind !== 'command') return null;
    if (!this.s.repeatableCommands.includes(mapping.name)) return null;

    touch.repeat = { name: mapping.name, dir, lastFire: t, interval: this.s.repeatIntervalMs, count: 0 };
    touch.consumed = true;
    this.state = 'REPEAT';
    touch.diag = { zone: touch.zone.id, kind: 'flick-hold', dir, dist: Math.round(dist) };

    return [...this.#runCommand(mapping.name), ev.repeat('start')];
  }

  /** Keep firing a held command while the thumb stays out past the threshold. */
  #pollRepeat(t) {
    const touch = this.touch;
    if (!touch || !touch.repeat) return [];

    const { x, y } = touch.last;
    const dx = x - touch.x0;
    const dy = y - touch.y0;
    if (Math.hypot(dx, dy) <= this.s.flickThresholdPx * 0.6) return [];
    if (screenFlickDirection(dx, dy) !== touch.repeat.dir) return [];

    if (t - touch.repeat.lastFire < touch.repeat.interval) return [];

    touch.repeat.count += 1;
    touch.repeat.lastFire = t;
    // Accelerate, the way a held key does, so deleting a sentence is not a chore.
    touch.repeat.interval = Math.max(
      this.s.repeatMinIntervalMs,
      Math.round(touch.repeat.interval * 0.86),
    );
    return this.#runCommand(touch.repeat.name);
  }

  /** @returns {Array<object>} events */
  onTouchUp(x, y, t) {
    if (!this.touch) return [];
    const touch = this.touch;
    const events = [];

    if (this.state === 'REPEAT') {
      events.push(ev.repeat('stop'));
    } else if (this.state === 'WHEEL') {
      const picked = resolveWheelItem(x, y, touch.wheel);
      events.push(ev.wheel('close', touch.wheel));
      this.stickyWheel = null;
      if (picked) {
        events.push(...this.#commitText(picked.item, 'wheel'));
      } else {
        events.push(ev.reject('wheel-cancel'));
      }
    } else if (!touch.consumed) {
      events.push(...this.#classify(x, y, t));
    }

    if (touch.zone) events.push(ev.zone('exit', touch.zone.id));
    this.touch = null;
    this.state = 'IDLE';
    return events;
  }

  onTouchCancel() {
    return this.cancel();
  }

  // ---------------------------------------------------------------- classification

  #classify(x, y, t) {
    const touch = this.touch;
    const { zone, arc } = touch;
    const dx = x - touch.x0;
    const dy = y - touch.y0;
    const dist = Math.hypot(dx, dy);
    const duration = t - touch.t0;

    const distinct = [];
    for (const node of touch.path) {
      if (distinct[distinct.length - 1] !== node.zone.id) distinct.push(node.zone.id);
    }

    // ---- 1. Chord: a sweep along the arc across two or more zones (§4.2)
    if (distinct.length >= 2 && this.#transitionsInTime(touch.path)) {
      const chorded = this.#tryChord(x, y, distinct);
      if (chorded) return chorded;
    }

    // ---- 2. Flick: displacement past threshold, direction in screen space (§4.1)
    if (dist > this.s.flickThresholdPx) {
      if (this.s.flickTimeoutMs > 0 && duration > this.s.flickTimeoutMs) {
        return [ev.reject('flick-timeout')];
      }
      // Fails the speed test => a rolling thumb, not a flick. Fall through to the tap.
      if (this.#isFlick(dist, duration)) {
        const dir = screenFlickDirection(dx, dy);
        const mapping = zone.flicks[dir];
        this.touch.diag = { zone: zone.id, kind: 'flick', dir, dist: Math.round(dist), ms: Math.round(duration) };
        if (!mapping) return [ev.reject(`unmapped-flick:${zone.id}:${dir}`), ev.haptic('reject')];
        return this.#execute(mapping);
      }
    }

    // ---- 3. Tap: everything else (§4.1)
    this.lastTap = { zoneId: zone.id, t };
    this.touch.diag = { zone: zone.id, kind: 'tap', dist: Math.round(dist), ms: Math.round(duration) };
    return this.#execute(zone.tapToken, 'tap');
  }

  /**
   * Decide whether a multi-zone stroke is really a chord, and resolve it if so.
   *
   * Returns null to mean "not a chord" — the caller then falls through to the flick and
   * tap branches. Falling through matters: on the right arc a leftward flick and a sweep
   * to the next zone are the *same physical motion* (R2 flick-left "d" vs the R2>R3
   * chord "st"), so the tests below have to be genuinely discriminating, and anything
   * that fails them must still be readable as a flick rather than dying as a dead key.
   *
   * Three tests, measured from touch-down to release:
   *
   *   LANDING — the stroke has to finish *on the arc*, inside the zone it claims to have
   *     reached. A cardinal flick usually exits the annulus or the arc's sweep entirely.
   *   TRAVEL — at least `chord_angular_frac` of a zone width of angular travel. This is
   *     the sharpest of the three: a real sweep between two zone centres covers a full
   *     zone width (22.5 degrees in the shipped layout), whereas a flick that merely
   *     clips the next sector on its way out only reaches 13-14 degrees. In other words,
   *     a chord has to arrive at the next key, not just graze it.
   *   DRIFT — radial movement stays within `chord_radial_drift_frac` of the band. A thumb
   *     travelling along the arc holds a near-constant radius; a long flick pushes across
   *     the band and is caught here even if it racks up enough angular travel.
   */
  #tryChord(x, y, distinct) {
    const touch = this.touch;
    const { arc, zone } = touch;
    const tail = touch.path[touch.path.length - 1];

    const landing = resolveZone(x, y, this.arcs, { mode: 'strict' });
    if (!landing || landing.zone.id !== tail.zone.id) return null;

    const pEnd = toPolar(x, y, arc.origin);
    if (Math.abs(angleDelta(touch.polar0.theta, pEnd.theta)) < zone.width * this.s.chordAngularFrac) {
      return null;
    }
    if (Math.abs(pEnd.r - touch.polar0.r) > arc.chordDrift) return null;

    const chord = this.#matchChord(distinct);
    if (chord) {
      this.touch.diag = { zone: distinct.join('>'), kind: 'chord' };
      return this.#commitText(chord.output, 'chord');
    }

    if (this.s.sequentialSlideFallback) {
      const text = distinct
        .map((id) => this.layout.zonesById.get(id))
        .filter((z) => z.tapToken.kind === 'text')
        .map((z) => z.tapToken.text)
        .join('');
      if (text) return this.#commitText(text, 'slide');
    }

    return null;
  }

  /**
   * Is a stroke past the flick threshold actually a flick, or a tap with a rolling thumb?
   *
   * On a touchscreen a thumb pivots as it presses: a plain tap routinely drifts 25-35px,
   * which is more than the spec's 24px threshold, so distance alone turns ordinary taps
   * into flicks. That shows up as a keyboard that types the wrong letter constantly.
   *
   * A deliberate flick is separated from a roll by being either decisively long or fast.
   * The spec's `Δt < 220ms` gate (§4.1) was reaching for this, but duration on its own
   * also rejects slow deliberate flicks; speed is the property that actually differs.
   */
  #isFlick(dist, duration) {
    if (dist >= this.s.flickCertainPx) return true;
    if (this.s.flickMinVelocity <= 0) return true;
    const velocity = duration > 0 ? dist / duration : Infinity;
    return velocity >= this.s.flickMinVelocity;
  }

  /** Was every zone-to-zone transition quick enough to read as one fluid stroke? (§4.2) */
  #transitionsInTime(path) {
    if (this.s.chordTimeoutMs <= 0) return true;
    for (let i = 1; i < path.length; i += 1) {
      if (path[i].t - path[i - 1].t > this.s.chordTimeoutMs) return false;
    }
    return true;
  }

  /**
   * Find the chord a zone path represents.
   *
   * Tried in order: the exact path, then — only for a sweep that moved monotonically
   * across the arc — the endpoints alone. That fallback is what makes the spec's own
   * `R3 -> R1` (T->H, "th") chord reachable at all: R2 sits angularly between them, so a
   * continuous thumb drag necessarily crosses it and the literal path is R3>R2>R1. A
   * monotonic sweep from A to B *is* the A-to-B chord.
   */
  #matchChord(distinct) {
    const exact = this.layout.chordIndex.get(chordKey(distinct));
    if (exact) return exact;
    if (distinct.length > 2 && this.#isMonotonicSweep(distinct)) {
      return this.layout.chordIndex.get(chordKey([distinct[0], distinct[distinct.length - 1]])) ?? null;
    }
    return null;
  }

  /** Did the stroke sweep one way across the arc, without doubling back? */
  #isMonotonicSweep(distinct) {
    const idx = distinct.map((id) => this.layout.zonesById.get(id)?.index);
    if (idx.some((i) => i === undefined)) return false;
    const rising = idx.every((v, i) => i === 0 || v > idx[i - 1]);
    const falling = idx.every((v, i) => i === 0 || v < idx[i - 1]);
    return rising || falling;
  }

  // ---------------------------------------------------------------- token execution

  #execute(mapping, source = 'flick') {
    switch (mapping.kind) {
      case 'text':
        return this.#commitText(mapping.text, source);
      case 'command':
        return this.#runCommand(mapping.name);
      case 'layer':
        return this.#openStickyWheel(mapping.name);
      default:
        return [ev.reject('unmapped')];
    }
  }

  #commitText(text, source = 'flick') {
    const events = [];
    let out = text;
    if (this.capsLock) {
      out = out.toUpperCase();
    } else if (this.shiftNext) {
      out = out.charAt(0).toUpperCase() + out.slice(1);
      this.shiftNext = false;
      events.push(ev.modifier(this.shiftNext, this.capsLock));
    }
    events.push(ev.commit(out, source, this.touch?.diag ?? null));
    events.push(ev.haptic(source === 'chord' ? 'chord' : 'commit'));
    return events;
  }

  #runCommand(name) {
    if (name === 'SHIFT' || name === 'CAPS') return [...this.#applyShiftToken(), ev.haptic('commit')];
    return [ev.command(name, this.touch?.diag ?? null), ev.haptic('commit')];
  }

  /**
   * Three-state shift cycle: off -> shift-next -> caps-lock -> off. The spec's tables
   * name L1 flick-left "[Caps Lock]" while its JSON emits "SHIFT"; cycling through one
   * token satisfies both without a second key.
   */
  #applyShiftToken() {
    if (this.capsLock) {
      this.capsLock = false;
      this.shiftNext = false;
    } else if (this.shiftNext) {
      this.shiftNext = false;
      this.capsLock = true;
    } else {
      this.shiftNext = true;
    }
    return [ev.modifier(this.shiftNext, this.capsLock)];
  }

  #openStickyWheel(name) {
    const spec = this.layout.layers[name];
    if (!spec) return [ev.reject(`missing-layer:${name}`)];
    const zone = this.touch?.zone ?? this.layout.zones[0];
    const arc = this.touch?.arc ?? this.arcs[0];
    if (!arc) return [ev.reject('no-geometry')];
    this.stickyWheel = buildWheel(zone, arc, spec, this.viewport);
    return [ev.wheel('open', this.stickyWheel), ev.haptic('heavy')];
  }

  /** Dismiss a sticky wheel without selecting (host: tap outside / Escape). */
  dismissWheel() {
    if (!this.stickyWheel) return [];
    this.stickyWheel = null;
    return [ev.wheel('close', null)];
  }
}
