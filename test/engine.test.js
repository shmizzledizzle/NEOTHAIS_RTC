import test from 'node:test';
import assert from 'node:assert/strict';

import { fromPolar } from '../src/geometry.js';
import { FLICK_DIRECTIONS, SENSITIVITY } from '../src/layout.js';
import { auditCollisions } from '../tools/audit-collisions.mjs';
import { processor, pointIn, stroke, committed, commands, modifiers, drag, arcOf, V1 } from './helpers.js';

/**
 * Flicks that no chord sweep can be confused with — everything except the placements the
 * collision audit reports as shadowed. A flick can point along the arc and still be safe
 * if no chord is defined in that direction, so "not shadowed" is the right filter here,
 * not "not tangential".
 */
function safeFlicks(model) {
  const shadowed = new Set(
    auditCollisions(model).findings.map((f) => `${f.zone}:${f.dir}`),
  );
  const out = [];
  for (const zone of model.zones) {
    for (const dir of FLICK_DIRECTIONS) {
      const mapping = zone.flicks[dir];
      if (!mapping || shadowed.has(`${zone.id}:${dir}`)) continue;
      out.push({ zone, dir, mapping });
    }
  }
  return out;
}

/** Tap: touch down and up in the same spot. */
function tap(p, arcs, zoneId, t = 1000) {
  const pt = pointIn(arcs, zoneId);
  return stroke(p, [[pt.x, pt.y, t], [pt.x, pt.y, t + 60]]);
}

/** Flick: straight-line displacement in a screen direction. */
function flick(p, arcs, zoneId, dir, { t0 = 1000, ms = 120, dist = 36 } = {}) {
  const pt = pointIn(arcs, zoneId);
  const vec = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[dir];
  const to = { x: pt.x + vec[0] * dist, y: pt.y + vec[1] * dist };
  return stroke(p, drag(pt, to, { t0, ms }));
}

// ------------------------------------------------------------------ taps

test('tapping each zone emits its primary character', () => {
  const { p, arcs } = processor();
  const expected = { L1: 'a', L2: 'o', L3: 'i', L4: 'n', R1: 'h', R2: 's', R3: 't', R4: 'e' };
  for (const [zoneId, char] of Object.entries(expected)) {
    p.reset();
    p.setArcs(arcs);
    assert.equal(committed(tap(p, arcs, zoneId)), char, `${zoneId} should type "${char}"`);
  }
});

test('a slow press with no movement still types (spec would drop it)', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R4');
  // 300ms: past the spec's 150ms tap window, short of the 350ms long-press.
  const events = stroke(p, [[pt.x, pt.y, 0], [pt.x, pt.y, 300]]);
  assert.equal(committed(events), 'e');
});

test('a touch outside both arcs types nothing', () => {
  const { p, arcs, viewport } = processor();
  const events = stroke(p, [[viewport.w / 2, 40, 0], [viewport.w / 2, 40, 60]]);
  assert.equal(committed(events), '');
  assert.ok(events.some((e) => e.type === 'reject'));
});

// ------------------------------------------------------------------ flicks

test('every radially-aligned flick emits exactly its mapped token', () => {
  // Tangential flicks share their motion with a chord sweep and are covered separately.
  const { p, arcs, model } = processor();
  let checked = 0;
  for (const { zone, dir, mapping } of safeFlicks(model)) {
    p.reset();
    p.setArcs(arcs);
    const events = flick(p, arcs, zone.id, dir);
    const label = `${zone.id} flick-${dir} => ${mapping.token}`;
    if (mapping.kind === 'text') {
      assert.equal(committed(events), mapping.text, label);
    } else if (mapping.kind === 'command') {
      if (mapping.name === 'SHIFT' || mapping.name === 'CAPS') {
        assert.equal(modifiers(events).length, 1, label);
      } else {
        assert.deepEqual(commands(events), [mapping.name], label);
      }
    } else {
      assert.ok(events.some((e) => e.type === 'wheel' && e.phase === 'open'), label);
    }
    checked += 1;
  }
  assert.ok(checked >= 20, `expected broad coverage, only checked ${checked}`);
});

test('every letter of the alphabet is typeable by a real gesture', () => {
  // The end-to-end version of the spec's zero-prediction promise (§1.5): not just
  // "the letter appears in the config" but "some gesture actually produces it".
  const { p, arcs, model } = processor();
  const reach = new Map();
  for (const zone of model.zones) reach.set(zone.tap, { zone, kind: 'tap' });
  for (const { zone, dir, mapping } of safeFlicks(model)) {
    if (mapping.kind === 'text' && mapping.text.length === 1 && !reach.has(mapping.text)) {
      reach.set(mapping.text, { zone, dir, kind: 'flick' });
    }
  }

  const missing = [];
  for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
    const how = reach.get(letter);
    if (!how) {
      missing.push(`${letter} (no gesture)`);
      continue;
    }
    p.reset();
    p.setArcs(arcs);
    const events = how.kind === 'tap' ? tap(p, arcs, how.zone.id) : flick(p, arcs, how.zone.id, how.dir);
    if (committed(events) !== letter) {
      missing.push(`${letter} (${how.zone.id} ${how.dir ?? 'tap'} gave "${committed(events)}")`);
    }
  }
  assert.deepEqual(missing, [], 'letters not reachable by any gesture');
});

test('space, backspace and enter are all reachable', () => {
  const { p, arcs, model } = processor();
  for (const name of ['SPACE', 'BACKSPACE', 'ENTER']) {
    const spot = safeFlicks(model).find((f) => f.mapping.kind === 'command' && f.mapping.name === name);
    assert.ok(spot, `${name} has no collision-free gesture`);
    p.reset();
    p.setArcs(arcs);
    assert.deepEqual(commands(flick(p, arcs, spot.zone.id, spot.dir)), [name]);
  }
});

test('a flick that clips a neighbouring zone is still a flick, not a chord', () => {
  // The regression this engine exists to prevent: L1 flick-down sweeps out through the
  // bottom of L1's sector, and chord-first ordering would try to make it a sweep.
  const { p, arcs } = processor();
  assert.equal(committed(flick(p, arcs, 'L1', 'down', { dist: 60 })), 'u');
});

test('flick_timeout_ms, when enabled, rejects a slow flick', () => {
  const { p, arcs } = processor();
  p.s.flickTimeoutMs = 220; // the spec's §4.1 value
  const events = flick(p, arcs, 'R3', 'up', { ms: 900 });
  assert.equal(committed(events), '');
  assert.ok(events.some((e) => e.type === 'reject' && e.reason === 'flick-timeout'));
});

// ------------------------------------------------------------------ chords

/** Sweep tangentially along an arc from one zone centre to another. */
function chord(p, arcs, fromId, toId, opts = {}) {
  const a = pointIn(arcs, fromId, 0.5, 0.5);
  const b = pointIn(arcs, toId, 0.5, 0.5);
  return stroke(p, drag(a, b, { ms: opts.ms ?? 200, steps: opts.steps ?? 14 }));
}

test('adjacent-zone chords emit their bigrams', () => {
  const { p, arcs } = processor();
  const cases = [['L4', 'L3', 'in'], ['L1', 'L2', 'an'], ['R2', 'R3', 'st'], ['R3', 'R4', 'te'], ['R4', 'R3', 'er']];
  for (const [from, to, out] of cases) {
    p.reset();
    p.setArcs(arcs);
    assert.equal(committed(chord(p, arcs, from, to)), out, `${from}>${to} => "${out}"`);
  }
});

test('R3 to R1 emits "th" even though the sweep must cross R2', () => {
  const { p, arcs } = processor();
  const events = chord(p, arcs, 'R3', 'R1');
  const visited = events.filter((e) => e.type === 'zone' && e.phase === 'enter').map((e) => e.zoneId);
  assert.deepEqual(visited, ['R3', 'R2', 'R1'], 'the literal path really does include R2');
  assert.equal(committed(events), 'th');
});

test('a sweep that doubles back on itself is not a chord', () => {
  const { p, arcs } = processor();
  const a = pointIn(arcs, 'R3');
  const b = pointIn(arcs, 'R4');
  const samples = [...drag(a, b, { ms: 160, steps: 12 }), [b.x, b.y - 40, 190]];
  assert.notEqual(committed(stroke(p, samples)), 'te', 'R3>R4>R3 must not resolve as R3>R4');
});

test('a long flick never masquerades as a chord', () => {
  // Angular travel alone would let a long flick out of L1 resolve as the L1>L2 chord
  // ("an"); the radial-drift test is what catches it. L1 flick-up is deliberately unmapped
  // in V2 — it is the same motion as that sweep — so the stroke must produce nothing at
  // all rather than a bigram.
  const { p, arcs } = processor();
  const events = flick(p, arcs, 'L1', 'up', { dist: 130 });
  assert.equal(committed(events), '');
  assert.ok(events.some((e) => e.type === 'reject'), 'expected a rejected flick, not a chord');

  // The same guard on a zone whose upward flick *is* mapped and radial.
  p.reset();
  p.setArcs(arcs);
  assert.equal(committed(flick(p, arcs, 'L4', 'up', { dist: 130 })), 'g');
});

test('a sweep with no matching chord degrades to its net-direction flick', () => {
  // No L2>L1 chord exists, so the stroke is re-read as the flick it also resembles.
  // Falling through matters: on the right arc "flick left" and "sweep to the next zone"
  // are the same motion, so a strict reject would make BACKSPACE unreachable.
  const { p, arcs } = processor();
  assert.equal(committed(chord(p, arcs, 'L2', 'L1', { ms: 90 })), 'p', 'L2 flick-down');
});

test('an unmatched sweep reads as its flick at ordinary speed', () => {
  // Reported from the phone: swiping left on O for "b" kept typing "o". A 40px swipe was
  // being read as a tap unless thrown in under 180ms, which is a flick-flick, not a swipe.
  const { p, arcs } = processor();
  assert.equal(committed(chord(p, arcs, 'L2', 'L1', { ms: 400 })), 'p', 'L2 flick-down');
});

test('the precise preset restores the stricter reading', () => {
  // Which of the two is right depends on the hand, so it is a setting rather than a guess.
  const { p, arcs } = processor();
  p.setSensitivity(SENSITIVITY.precise);
  assert.equal(committed(chord(p, arcs, 'L2', 'L1', { ms: 400 })), 'o');
});

test('a chord and its neighbouring flick both stay reachable', () => {
  // R2's leftward flick points straight along the arc into R3, so V2 moves "d" to the
  // radial downward flick. The sweep and the flick then coexist without ambiguity.
  const { p, arcs } = processor();
  assert.equal(committed(chord(p, arcs, 'R2', 'R3')), 'st', 'sweeping R2 to R3 gives the bigram');
  p.reset();
  p.setArcs(arcs);
  assert.equal(committed(flick(p, arcs, 'R2', 'down')), 'd', 'flicking down still reaches "d"');
});

test('a chord broken by a long pause is not a chord', () => {
  const { p, arcs } = processor();
  const a = pointIn(arcs, 'L4');
  const b = pointIn(arcs, 'L3');
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const samples = [
    [a.x, a.y, 0],
    [mid.x, mid.y, 40],
    [b.x, b.y, 2000], // 2s dwell between zones, way past chord_timeout_ms
    [b.x, b.y, 2040],
  ];
  const events = stroke(p, samples);
  assert.notEqual(committed(events), 'in');
});

test('sequential_slide_fallback types the visited zones when no chord matches', () => {
  const { p, arcs } = processor();
  p.s.sequentialSlideFallback = true;
  assert.equal(committed(chord(p, arcs, 'L1', 'L3')), 'aoi');
});

test('chords never span both thumb arcs', () => {
  const { p, arcs } = processor();
  const a = pointIn(arcs, 'L1');
  const b = pointIn(arcs, 'R4');
  const events = stroke(p, drag(a, b, { ms: 220, steps: 20 }));
  const visited = events.filter((e) => e.type === 'zone' && e.phase === 'enter').map((e) => e.zoneId);
  assert.ok(visited.every((id) => id.startsWith('L')), `right-arc zone leaked in: ${visited.join(',')}`);
});

// ------------------------------------------------------------------ shift

test('shift cycles off -> next -> caps-lock -> off', () => {
  const { p, arcs } = processor();
  assert.equal(p.shiftNext, false);

  flick(p, arcs, 'L1', 'left');
  assert.equal(p.shiftNext, true);
  assert.equal(committed(tap(p, arcs, 'L1', 2000)), 'A', 'shift-next capitalises one letter');
  assert.equal(p.shiftNext, false, 'and then clears');

  flick(p, arcs, 'L1', 'left', { t0: 3000 });
  flick(p, arcs, 'L1', 'left', { t0: 4000 });
  assert.equal(p.capsLock, true);
  assert.equal(committed(tap(p, arcs, 'R4', 5000)), 'E');
  assert.equal(committed(tap(p, arcs, 'R4', 6000)), 'E', 'caps lock is sticky');

  flick(p, arcs, 'L1', 'left', { t0: 7000 });
  assert.equal(p.capsLock, false);
  assert.equal(committed(tap(p, arcs, 'R4', 8000)), 'e');
});

test('shift capitalises only the first letter of a chord', () => {
  const { p, arcs } = processor();
  flick(p, arcs, 'L1', 'left');
  assert.equal(committed(chord(p, arcs, 'R3', 'R1')), 'Th');
});

test('caps lock upper-cases a whole chord', () => {
  const { p, arcs } = processor();
  p.capsLock = true;
  assert.equal(committed(chord(p, arcs, 'R3', 'R1')), 'TH');
});

test('double letters are typeable — double-tap shift is off by default', () => {
  // The spec's §4.3 double-tap-for-shift claims the *start* of a gesture, so with it on,
  // the second letter of "see" or "all" silently becomes a modifier. Off by default.
  const { p, arcs } = processor();
  assert.equal(committed(tap(p, arcs, 'R4', 1000)), 'e');
  assert.equal(committed(tap(p, arcs, 'R4', 1090)), 'e', 'the repeat must type, not shift');
  assert.equal(p.shiftNext, false);
});

test('a chord starting on the zone just tapped is not swallowed', () => {
  const { p, arcs } = processor();
  assert.equal(committed(tap(p, arcs, 'L1', 1000)), 'a');
  assert.equal(committed(chord(p, arcs, 'L1', 'L2')), 'an', 'tap "a" then sweep away from L1');
});

test('double_tap_shift, when enabled, arms shift on the second tap', () => {
  const { p, arcs } = processor();
  p.s.doubleTapShift = true;
  assert.equal(committed(tap(p, arcs, 'L3', 1000)), 'i');
  const second = tap(p, arcs, 'L3', 1100); // inside double_tap_ms
  assert.equal(committed(second), '', 'the second tap is the modifier, not a letter');
  assert.equal(p.shiftNext, true);
  assert.equal(committed(tap(p, arcs, 'L3', 3000)), 'I');
});

test('two slow taps on the same zone are two letters, not a modifier', () => {
  const { p, arcs } = processor();
  assert.equal(committed(tap(p, arcs, 'L3', 1000)), 'i');
  assert.equal(committed(tap(p, arcs, 'L3', 5000)), 'i');
  assert.equal(p.shiftNext, false);
});

// ------------------------------------------------------------------ symbol wheel

test('long press opens the symbol wheel and release selects a digit', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'L4');

  p.onTouchDown(pt.x, pt.y, 0);
  assert.deepEqual(p.poll(200), [], 'nothing before 350ms');
  const opened = p.poll(400);
  const open = opened.find((e) => e.type === 'wheel' && e.phase === 'open');
  assert.ok(open, 'long press should open the wheel');

  const wheel = open.wheel;
  const digitRing = wheel.rings.length - 1;
  const target = wheel.rings[digitRing].items.indexOf('7');
  const dest = fromPolar(
    (wheel.rings[digitRing].rInner + wheel.rings[digitRing].rOuter) / 2,
    wheel.baseAngle - wheel.span / 2 + (wheel.span / wheel.rings[digitRing].items.length) * (target + 0.5),
    wheel.center,
  );
  p.onTouchMove(dest.x, dest.y, 450);
  assert.equal(committed(p.onTouchUp(dest.x, dest.y, 500)), '7');
});

test('releasing in the wheel dead zone cancels', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'L4');
  p.onTouchDown(pt.x, pt.y, 0);
  const wheel = p.poll(400).find((e) => e.type === 'wheel' && e.phase === 'open').wheel;
  const events = p.onTouchUp(wheel.center.x, wheel.center.y, 450);
  assert.equal(committed(events), '');
  assert.ok(events.some((e) => e.type === 'reject' && e.reason === 'wheel-cancel'));
});

test('moving before 350ms prevents the long press', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'L4');
  p.onTouchDown(pt.x, pt.y, 0);
  p.onTouchMove(pt.x, pt.y - 60, 100);
  assert.deepEqual(p.poll(500), [], 'a moved finger is a flick in progress, not a long press');
  assert.equal(committed(p.onTouchUp(pt.x, pt.y - 60, 520)), 'g');
});

test('the NUM_LAYER flick opens a sticky wheel that the next touch selects from', () => {
  const { p, arcs } = processor();
  const opened = flick(p, arcs, 'L4', 'left');
  const open = opened.find((e) => e.type === 'wheel' && e.phase === 'open');
  assert.ok(open, 'L4 flick-left should open NUM_LAYER');
  assert.equal(committed(opened), '');

  const wheel = open.wheel;
  const ring = 0;
  const target = wheel.rings[ring].items.indexOf('@');
  const dest = fromPolar(
    (wheel.rings[ring].rInner + wheel.rings[ring].rOuter) / 2,
    wheel.baseAngle - wheel.span / 2 + (wheel.span / wheel.rings[ring].items.length) * (target + 0.5),
    wheel.center,
  );
  p.onTouchDown(dest.x, dest.y, 2000);
  assert.equal(committed(p.onTouchUp(dest.x, dest.y, 2050)), '@');
  assert.equal(p.stickyWheel, null, 'wheel closes after a selection');
});

test('the PUNCT flick opens the punctuation layer', () => {
  const { p, arcs } = processor();
  const open = flick(p, arcs, 'R3', 'down').find((e) => e.type === 'wheel' && e.phase === 'open');
  assert.ok(open);
  assert.ok(open.wheel.rings.some((r) => r.items.includes('.')), 'PUNCT should offer a full stop');
});

// ------------------------------------------------------------------ robustness

test('a resize mid-gesture abandons the stroke instead of typing garbage', () => {
  const { p, arcs, model } = processor();
  const pt = pointIn(arcs, 'R2');
  p.onTouchDown(pt.x, pt.y, 0);
  p.setArcs(arcs.map((a) => ({ ...a }))); // stand-in for a recompute
  assert.equal(p.state, 'IDLE');
  assert.deepEqual(p.onTouchUp(pt.x, pt.y, 60), []);
  assert.ok(model.zones.length === 8);
});

test('touch cancel emits no input', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R2');
  p.onTouchDown(pt.x, pt.y, 0);
  assert.equal(committed(p.onTouchCancel()), '');
  assert.equal(committed(p.onTouchUp(pt.x, pt.y, 60)), '');
});

test('move and up without a preceding down are inert', () => {
  const { p } = processor();
  assert.deepEqual(p.onTouchMove(10, 10, 0), []);
  assert.deepEqual(p.onTouchUp(10, 10, 10), []);
  assert.deepEqual(p.poll(100), []);
});

test('typing a full word end to end', () => {
  const { p, arcs } = processor();
  let out = '';
  let t = 0;
  const next = () => (t += 500);

  // "the" = R3>R1 chord ("th") + R4 tap ("e")
  out += committed(chord(p, arcs, 'R3', 'R1'));
  t = 1000;
  out += committed(tap(p, arcs, 'R4', next()));
  out += committed(flick(p, arcs, 'R1', 'down', { t0: next() })) || ' ';
  // "in" = L4>L3 chord
  out += committed(chord(p, arcs, 'L4', 'L3'));
  assert.equal(out, 'the in');
});

// ------------------------------------------------------------------ rolling thumb vs flick

test('a rolling thumb stays a tap however fast it rolls', () => {
  // The failure this exists to stop: a plain tap pivots the thumb 25-30px on a phone. Speed
  // cannot be the guard — a tap is *quick*, so a roll during one is faster than a slow
  // deliberate swipe. Distance is what separates them.
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R1');
  for (const ms of [90, 200, 400]) {
    p.reset();
    p.setArcs(arcs);
    const roll = drag(pt, { x: pt.x, y: pt.y - 28 }, { ms, steps: 8 });
    assert.equal(committed(stroke(p, roll)), 'h', `28px roll over ${ms}ms should tap`);
  }
});

test('a deliberate swipe is a flick at any ordinary speed', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R1');
  for (const ms of [90, 250, 400]) {
    p.reset();
    p.setArcs(arcs);
    const swipe = drag(pt, { x: pt.x, y: pt.y - 42 }, { ms, steps: 8 });
    assert.deepEqual(commands(stroke(p, swipe)), ['BACKSPACE'], `42px swipe over ${ms}ms`);
  }
});

test('sensitivity presets move the line between tap and swipe', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R1');
  const swipe = () => drag(pt, { x: pt.x, y: pt.y - 34 }, { ms: 300, steps: 8 });

  p.setSensitivity(SENSITIVITY.easy);
  assert.deepEqual(commands(stroke(p, swipe())), ['BACKSPACE'], 'easy: 34px registers');

  p.reset();
  p.setArcs(arcs);
  p.setSensitivity(SENSITIVITY.precise);
  assert.equal(committed(stroke(p, swipe())), 'h', 'precise: 34px is a tap');
});

test('a decisively long drag is a flick however slowly it is drawn', () => {
  // Past flick_certain_px there is no other plausible reading, so speed stops mattering.
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'L4');
  const far = drag(pt, { x: pt.x, y: pt.y + 70 }, { ms: 700, steps: 14 });
  assert.equal(committed(stroke(p, far)), 'k');
});

test('the velocity gate can be turned off', () => {
  const { p, arcs } = processor();
  p.s.flickMinVelocity = 0;
  const pt = pointIn(arcs, 'R1');
  const slow = drag(pt, { x: pt.x, y: pt.y - 40 }, { ms: 400, steps: 10 });
  assert.deepEqual(commands(stroke(p, slow)), ['BACKSPACE']);
});

test('gestures report how they were recognised', () => {
  const { p, arcs } = processor();
  const tapped = tap(p, arcs, 'R3').find((e) => e.type === 'commit');
  assert.equal(tapped.via.kind, 'tap');
  assert.equal(tapped.via.zone, 'R3');

  p.reset();
  p.setArcs(arcs);
  const flicked = flick(p, arcs, 'R2', 'down').find((e) => e.type === 'commit');
  assert.equal(flicked.via.kind, 'flick');
  assert.equal(flicked.via.dir, 'down');

  p.reset();
  p.setArcs(arcs);
  const chorded = chord(p, arcs, 'R3', 'R1').find((e) => e.type === 'commit');
  assert.equal(chorded.via.kind, 'chord');
  assert.equal(chorded.via.zone, 'R3>R2>R1');
});

// ------------------------------------------------------------------ held backspace

/** Flick out of a zone and keep holding, polling the clock as the host would. */
function flickAndHold(p, arcs, zoneId, dir, { holdMs = 1200, step = 20, dist = 40 } = {}) {
  const pt = pointIn(arcs, zoneId);
  const vec = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[dir];
  const to = { x: pt.x + vec[0] * dist, y: pt.y + vec[1] * dist };
  const events = [];
  events.push(...p.onTouchDown(pt.x, pt.y, 0));
  for (const [x, y, t] of drag(pt, to, { ms: 80, steps: 4 }).slice(1)) {
    events.push(...p.onTouchMove(x, y, t));
    events.push(...p.poll(t));
  }
  for (let t = 80; t <= holdMs; t += step) events.push(...p.poll(t));
  events.push(...p.onTouchUp(to.x, to.y, holdMs));
  return events;
}

test('flicking up on H and holding keeps deleting', () => {
  const { p, arcs } = processor();
  const events = flickAndHold(p, arcs, 'R1', 'up');
  const deletes = commands(events).filter((n) => n === 'BACKSPACE');
  assert.ok(deletes.length > 5, `expected repeats, got ${deletes.length}`);
  assert.ok(events.some((e) => e.type === 'repeat' && e.phase === 'start'));
  assert.ok(events.some((e) => e.type === 'repeat' && e.phase === 'stop'));
});

test('the flick itself does not repeat until the thumb settles', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R1');
  p.onTouchDown(pt.x, pt.y, 0);
  const events = [];
  for (const [x, y, t] of drag(pt, { x: pt.x, y: pt.y - 40 }, { ms: 80, steps: 4 }).slice(1)) {
    events.push(...p.onTouchMove(x, y, t));
    events.push(...p.poll(t));
  }
  assert.deepEqual(commands(events), [], 'still moving, so nothing has repeated yet');
  // Then it holds, and the first delete lands.
  const held = [];
  for (let t = 90; t <= 460; t += 20) held.push(...p.poll(t));
  assert.deepEqual(commands(held), ['BACKSPACE']);
});

test('a quick flick without holding deletes exactly once', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R1');
  const events = [];
  events.push(...p.onTouchDown(pt.x, pt.y, 0));
  for (const [x, y, t] of drag(pt, { x: pt.x, y: pt.y - 40 }, { ms: 80, steps: 4 }).slice(1)) {
    events.push(...p.onTouchMove(x, y, t));
    events.push(...p.poll(t));
  }
  events.push(...p.onTouchUp(pt.x, pt.y - 40, 90));
  assert.deepEqual(commands(events), ['BACKSPACE']);
});

test('repeat accelerates rather than firing at a fixed rate', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R1');
  p.onTouchDown(pt.x, pt.y, 0);
  for (const [x, y, t] of drag(pt, { x: pt.x, y: pt.y - 40 }, { ms: 80, steps: 4 }).slice(1)) {
    p.onTouchMove(x, y, t);
    p.poll(t);
  }
  const fires = [];
  for (let t = 80; t <= 2000; t += 2) {
    if (commands(p.poll(t)).length) fires.push(t);
  }
  const gaps = fires.slice(1).map((t, i) => t - fires[i]);
  assert.ok(gaps.length > 8, `expected many repeats, got ${gaps.length}`);
  assert.ok(gaps[gaps.length - 1] < gaps[0], `expected acceleration, gaps ${gaps[0]} -> ${gaps[gaps.length - 1]}`);
  assert.ok(Math.min(...gaps) >= 26 - 2, 'must not exceed repeat_min_interval_ms');
});

test('letters never auto-repeat, only listed commands do', () => {
  const { p, arcs } = processor();
  const events = flickAndHold(p, arcs, 'R2', 'down'); // "d"
  assert.equal(committed(events).length, 1, `"d" repeated: ${JSON.stringify(committed(events))}`);
  assert.ok(!events.some((e) => e.type === 'repeat'));
});

test('the inward swipe on H repeats too, not just the radial one', () => {
  // Backspace's natural gesture is an inward swipe, which runs along the arc. Requiring a
  // radial flick meant the one gesture people reach for was the one that would not repeat.
  const { p, arcs } = processor();
  const events = flickAndHold(p, arcs, 'R1', 'left');
  const deletes = commands(events).filter((n) => n === 'BACKSPACE');
  assert.ok(deletes.length > 4, `expected repeats from the inward swipe, got ${deletes.length}`);
});

test('a chord sweep that never pauses does not arm repeat', () => {
  // The safeguard that replaces the direction test: a sweep is continuously moving, so it
  // cannot satisfy the stillness requirement.
  const { p, arcs } = processor();
  const a = pointIn(arcs, 'R1');
  const b = pointIn(arcs, 'R4');
  const events = [];
  events.push(...p.onTouchDown(a.x, a.y, 0));
  for (const [x, y, t] of drag(a, b, { ms: 260, steps: 26 }).slice(1)) {
    events.push(...p.onTouchMove(x, y, t));
    events.push(...p.poll(t));
  }
  events.push(...p.onTouchUp(b.x, b.y, 270));
  assert.ok(!events.some((e) => e.type === 'repeat'), 'a moving sweep must not repeat');
  assert.equal(committed(events), 'he', 'and it still resolves as the chord');
});

test('sliding back toward the start pauses the repeat', () => {
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R1');
  p.onTouchDown(pt.x, pt.y, 0);
  for (const [x, y, t] of drag(pt, { x: pt.x, y: pt.y - 40 }, { ms: 80, steps: 4 }).slice(1)) {
    p.onTouchMove(x, y, t);
    p.poll(t);
  }
  p.onTouchMove(pt.x, pt.y - 2, 100); // thumb comes home
  const after = [];
  for (let t = 120; t <= 1600; t += 20) after.push(...p.poll(t));
  assert.deepEqual(commands(after), [], 'no deletes while parked at the origin');
});

// ------------------------------------------------------------------ symbol layers

/** Screen point of a wheel item, mirroring what the renderer draws. */
function wheelPoint(wheel, ring, index) {
  const g = wheel.rings[ring];
  const step = wheel.span / g.items.length;
  return fromPolar(
    (g.rInner + g.rOuter) / 2,
    wheel.baseAngle - wheel.span / 2 + step * (index + 0.5),
    wheel.center,
  );
}

test('dragging across an open symbol wheel does not throw', () => {
  // The crash this covers: the touch record for a press landing on an already-open wheel
  // was built separately from the one for a zone press, and was missing the field that
  // tracks when the thumb last moved. Opening punctuation and moving a finger threw
  // "Cannot read properties of undefined (reading 'x')".
  const { p, arcs } = processor();
  flick(p, arcs, 'R3', 'down'); // PUNCT
  const wheel = p.stickyWheel;
  assert.ok(wheel, 'the punctuation layer should be open');

  const target = wheelPoint(wheel, wheel.rings.length - 1, 0);
  p.onTouchDown(wheel.center.x, wheel.center.y, 2000);
  // The drag is the part that used to crash.
  p.onTouchMove(wheel.center.x + 10, wheel.center.y + 10, 2020);
  p.onTouchMove(target.x, target.y, 2060);
  const events = p.onTouchUp(target.x, target.y, 2090);
  assert.equal(committed(events), wheel.rings[wheel.rings.length - 1].items[0]);
});

test('the same holds for the number layer', () => {
  const { p, arcs } = processor();
  flick(p, arcs, 'L4', 'left'); // NUM_LAYER
  const wheel = p.stickyWheel;
  assert.ok(wheel);
  const ring = wheel.rings.length - 1;
  const seven = wheel.rings[ring].items.indexOf('7');
  const target = wheelPoint(wheel, ring, seven);
  p.onTouchDown(wheel.center.x, wheel.center.y, 3000);
  p.onTouchMove(target.x, target.y, 3040);
  assert.equal(committed(p.onTouchUp(target.x, target.y, 3080)), '7');
});

test('sliding between wheel items previews each one', () => {
  const { p, arcs } = processor();
  flick(p, arcs, 'L4', 'left');
  const wheel = p.stickyWheel;
  const ring = wheel.rings.length - 1;
  p.onTouchDown(wheel.center.x, wheel.center.y, 4000);

  const seen = [];
  for (let i = 0; i < wheel.rings[ring].items.length; i += 1) {
    const at = wheelPoint(wheel, ring, i);
    for (const e of p.onTouchMove(at.x, at.y, 4010 + i * 10)) {
      if (e.type === 'wheel' && e.phase === 'preview' && e.preview) seen.push(e.preview.item);
    }
  }
  assert.deepEqual(seen, wheel.rings[ring].items, 'every item should highlight as it is crossed');
});

test('a touch on a wheel and one on a zone carry the same fields', () => {
  // Guards the shape itself: the crash came from two records built in two places.
  const { p, arcs } = processor();
  const pt = pointIn(arcs, 'R3');
  p.onTouchDown(pt.x, pt.y, 0);
  const fromZone = Object.keys(p.touch).sort();
  p.onTouchUp(pt.x, pt.y, 40);

  p.reset();
  p.setViewport({ w: 390, h: 780 });
  p.setArcs(arcs);
  flick(p, arcs, 'L4', 'left', { t0: 1000 });
  p.onTouchDown(p.stickyWheel.center.x, p.stickyWheel.center.y, 2000);
  const fromWheel = Object.keys(p.touch).sort();

  assert.deepEqual(fromWheel, fromZone);
});
