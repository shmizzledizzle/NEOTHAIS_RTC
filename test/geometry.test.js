import test from 'node:test';
import assert from 'node:assert/strict';

import {
  toPolar,
  fromPolar,
  angleDelta,
  inAngularRange,
  resolveZone,
  screenFlickDirection,
  sectorPath,
  buildWheel,
  resolveWheelItem,
  wheelItemPosition,
  sectorCentroid,
  hintPosition,
  hintSpread,
  zoneVisual,
} from '../src/geometry.js';
import { layout, arcsFor, arcOf, pointIn, VIEWPORT } from './helpers.js';

const ORIGIN = { x: 100, y: 500 };

test('polar conversion treats screen-up as +90 degrees', () => {
  const up = toPolar(100, 400, ORIGIN);
  assert.equal(Math.round(up.theta), 90);
  assert.equal(Math.round(up.r), 100);

  const right = toPolar(200, 500, ORIGIN);
  assert.equal(Math.round(right.theta), 0);

  const down = toPolar(100, 600, ORIGIN);
  assert.equal(Math.round(down.theta), 270, 'theta is normalised to [0,360)');
});

test('toPolar and fromPolar round-trip', () => {
  for (const [r, theta] of [[80, 15], [120, 90], [95, 165], [60, 300]]) {
    const pt = fromPolar(r, theta, ORIGIN);
    const back = toPolar(pt.x, pt.y, ORIGIN);
    assert.ok(Math.abs(back.r - r) < 1e-9, `r ${back.r} != ${r}`);
    assert.ok(Math.abs(back.theta - theta) < 1e-9, `theta ${back.theta} != ${theta}`);
  }
});

test('angleDelta returns the signed shortest arc', () => {
  assert.equal(angleDelta(10, 40), 30);
  assert.equal(angleDelta(40, 10), -30);
  assert.equal(angleDelta(350, 10), 20, 'wraps forward across 0');
  assert.equal(angleDelta(10, 350), -20, 'wraps backward across 0');
});

test('inAngularRange is half-open and wrap-safe', () => {
  assert.ok(inAngularRange(90, 82.5, 105));
  assert.ok(inAngularRange(82.5, 82.5, 105), 'start is inclusive');
  assert.ok(!inAngularRange(105, 82.5, 105), 'end is exclusive');
  assert.ok(inAngularRange(5, 350, 20), 'range straddling 0');
  assert.ok(!inAngularRange(200, 350, 20));
});

test('flick direction matches the spec algorithm, in screen space', () => {
  assert.equal(screenFlickDirection(0, -40), 'up', 'negative screen y is up');
  assert.equal(screenFlickDirection(0, 40), 'down');
  assert.equal(screenFlickDirection(40, 0), 'right');
  assert.equal(screenFlickDirection(-40, 0), 'left');
  assert.equal(screenFlickDirection(30, -10), 'right', 'shallow diagonal resolves to nearest cardinal');
});

test('arc geometry places origins per spec §2.1 and keeps arcs apart', () => {
  const model = layout();
  const arcs = arcsFor(model);
  const left = arcs.find((a) => a.side === 'left');
  const right = arcs.find((a) => a.side === 'right');

  // Read the anchors from the layout rather than pinning them: they are a comfort setting
  // and have already been raised once off the bottom edge on real thumbs.
  const [lx, ly] = model.settings.leftOrigin;
  const [rx, ry] = model.settings.rightOrigin;
  assert.equal(left.origin.x, lx * VIEWPORT.w);
  assert.equal(left.origin.y, ly * VIEWPORT.h);
  assert.equal(right.origin.x, rx * VIEWPORT.w);
  assert.equal(right.origin.y, ry * VIEWPORT.h);
  assert.ok(ly > 0.7 && ly < 1, 'the thumb anchor belongs near the bottom of the surface');

  const gap = right.origin.x - left.origin.x;
  assert.ok(left.rMax + right.rMax <= gap + 1e-6, 'arcs must not overlap in the middle');
  assert.ok(left.rMax < left.origin.y, 'arc must fit above its origin');
  assert.ok(left.rMin < left.rMax);
});

test('every zone centre resolves to its own zone', () => {
  const model = layout();
  const arcs = arcsFor(model);
  for (const zone of model.zones) {
    const pt = pointIn(arcs, zone.id);
    const hit = resolveZone(pt.x, pt.y, arcs, { mode: 'strict' });
    assert.ok(hit, `${zone.id} centre resolved to nothing`);
    assert.equal(hit.zone.id, zone.id);
  }
});

test('a point below the inner radius hits nothing in strict mode', () => {
  const model = layout();
  const arcs = arcsFor(model);
  const left = arcOf(arcs, 'L2');
  const tooClose = fromPolar(left.rMin * 0.4, 48, left.origin);
  assert.equal(resolveZone(tooClose.x, tooClose.y, arcs, { mode: 'strict' }), null);
});

test('drag slop keeps a zone resolvable past the outer radius', () => {
  const model = layout();
  const arcs = arcsFor(model);
  const arc = arcOf(arcs, 'R3');
  const zone = arc.zones.find((z) => z.id === 'R3');
  const beyond = fromPolar(arc.rMax * 1.5, (zone.a0 + zone.a1) / 2, arc.origin);
  assert.equal(resolveZone(beyond.x, beyond.y, arcs, { mode: 'strict' }), null);
  assert.equal(resolveZone(beyond.x, beyond.y, arcs, { mode: 'drag' })?.zone.id, 'R3');
});

test('sector path is a closed two-arc annular wedge', () => {
  const path = sectorPath(ORIGIN, 60, 120, 15, 37.5);
  assert.match(path, /^M /);
  assert.match(path, /Z$/);
  assert.equal((path.match(/A /g) ?? []).length, 2);
});

test('wheel items resolve back to the positions they are drawn at', () => {
  const model = layout();
  const arcs = arcsFor(model);
  const arc = arcOf(arcs, 'L4');
  const zone = arc.zones.find((z) => z.id === 'L4');
  const wheel = buildWheel(zone, arc, model.layers.NUM_LAYER, VIEWPORT);

  for (let ring = 0; ring < wheel.rings.length; ring += 1) {
    const items = wheel.rings[ring].items;
    for (let i = 0; i < items.length; i += 1) {
      const pt = wheelItemPosition(wheel, ring, i);
      const hit = resolveWheelItem(pt.x, pt.y, wheel);
      assert.ok(hit, `ring ${ring} item ${i} (${items[i]}) resolved to nothing`);
      assert.equal(hit.item, items[i]);
      assert.equal(hit.ring, ring);
      assert.equal(hit.index, i);
    }
  }
});

test('wheel dead zone and overshoot both cancel', () => {
  const model = layout();
  const arcs = arcsFor(model);
  const arc = arcOf(arcs, 'L4');
  const zone = arc.zones.find((z) => z.id === 'L4');
  const wheel = buildWheel(zone, arc, model.layers.NUM_LAYER, VIEWPORT);

  assert.equal(resolveWheelItem(wheel.center.x, wheel.center.y, wheel), null, 'centre cancels');
  const far = fromPolar(500, wheel.baseAngle, wheel.center);
  assert.equal(resolveWheelItem(far.x, far.y, wheel), null, 'beyond the outer ring cancels');
  const behind = fromPolar(60, wheel.baseAngle + 180, wheel.center);
  assert.equal(resolveWheelItem(behind.x, behind.y, wheel), null, 'outside the fan cancels');
});

test('wheel is clamped to stay on the surface', () => {
  const model = layout();
  const arcs = arcsFor(model);
  for (const zoneId of ['L1', 'L4', 'R1', 'R4']) {
    const arc = arcOf(arcs, zoneId);
    const zone = arc.zones.find((z) => z.id === zoneId);
    const wheel = buildWheel(zone, arc, model.layers.NUM_LAYER, VIEWPORT);
    const reach = wheel.rings[wheel.rings.length - 1].rOuter;
    assert.ok(wheel.center.x - reach >= 0, `${zoneId} wheel overflows left edge`);
    assert.ok(wheel.center.x + reach <= VIEWPORT.w, `${zoneId} wheel overflows right edge`);
    assert.ok(wheel.center.y - reach >= 0, `${zoneId} wheel overflows top edge`);
  }
});

// ------------------------------------------------------------------ hint placement

test('with every hint shown, none strays into a neighbouring zone', () => {
  // The failure this guards: with one spread for all four directions, L4's rightward hint
  // ("x") and L3's leftward hint ("z") both landed on the boundary between them, unreadable
  // and ambiguous. When all 32 are on screen each must stay inside the sector it describes.
  const model = layout();
  const arcs = arcsFor(model);
  const strays = [];

  for (const arc of arcs) {
    for (const zone of arc.zones) {
      for (const dir of ['up', 'right', 'down', 'left']) {
        if (!zone.flicks[dir]) continue;
        const at = hintPosition(arc, zone, dir, 1, { confined: true });
        const hit = resolveZone(at.x, at.y, arcs, { mode: 'strict' });
        if (!hit || hit.zone.id !== zone.id) {
          strays.push(`${zone.id} ${dir} -> ${hit ? hit.zone.id : 'off-arc'}`);
        }
      }
    }
  }
  assert.deepEqual(strays, []);
});

test('showing one zone at a time puts its hints in an even ring', () => {
  // This is the arrangement that makes a hint's position mean its gesture: four letters
  // equidistant from the primary, each in the exact screen direction you swipe. Confined
  // inside a 20-degree wedge the sideways slots are barely 12px out, which cannot be made
  // to read next to a 25px primary letter — so the even ring is only possible when one
  // zone's hints have the surface to themselves.
  const model = layout();
  const arcs = arcsFor(model);
  for (const arc of arcs) {
    for (const zone of arc.zones) {
      const spreads = ['up', 'right', 'down', 'left']
        .filter((d) => zone.flicks[d])
        .map((d) => hintSpread(arc, zone, d, 1, { confined: false }));
      const spread = new Set(spreads.map((v) => v.toFixed(3)));
      assert.equal(spread.size, 1, `${zone.id} ring is uneven: ${spreads.join(', ')}`);
      assert.ok(spreads[0] >= 18, `${zone.id} ring is too tight at ${spreads[0].toFixed(1)}px`);
    }
  }
});

test('hints clear the primary glyph in whichever mode is showing', () => {
  const model = layout();
  const arcs = arcsFor(model);
  const band = arcs[0].band;
  // The renderer trades glyph size against hint density: all-at-once shrinks the primary.
  const cases = [
    { confined: false, glyph: band * 0.38, floor: 18 },
    { confined: true, glyph: band * 0.29, floor: 11 },
  ];
  for (const { confined, glyph, floor } of cases) {
    const tooClose = [];
    for (const arc of arcs) {
      for (const zone of arc.zones) {
        const v = zoneVisual(arc, zone);
        const centre = sectorCentroid(arc.origin, v.rMin, v.rMax, v.a0, v.a1);
        for (const dir of ['up', 'right', 'down', 'left']) {
          if (!zone.flicks[dir]) continue;
          const at = hintPosition(arc, zone, dir, 1, { confined });
          const gap = Math.hypot(at.x - centre.x, at.y - centre.y);
          if (gap < floor) tooClose.push(`${zone.id} ${dir} ${gap.toFixed(1)}px`);
        }
      }
    }
    assert.deepEqual(tooClose, [], `confined=${confined} (glyph ~${glyph.toFixed(0)}px)`);
  }
});

test('a bigger letter scale pushes hints out', () => {
  const model = layout();
  const arcs = arcsFor(model);
  const arc = arcs[0];
  const zone = arc.zones[1];
  assert.ok(hintSpread(arc, zone, 'up', 1.5) > hintSpread(arc, zone, 'up', 1));
  // Confined, sideways room is far tighter than upward room — the reason for the split.
  assert.ok(
    hintSpread(arc, zone, 'right', 1, { confined: true })
      < hintSpread(arc, zone, 'up', 1, { confined: true }),
  );
});

test('the drawn wedge is narrower than the touch target', () => {
  // The gutter is cosmetic on purpose: letters need separating, accuracy does not need
  // sacrificing, so hit testing still covers the full sector.
  const model = layout();
  const arcs = arcsFor(model);
  for (const arc of arcs) {
    for (const zone of arc.zones) {
      const v = zoneVisual(arc, zone);
      assert.ok(v.a0 > zone.a0 && v.a1 < zone.a1, `${zone.id} has no gutter`);
      assert.ok(v.rMin > arc.rMin && v.rMax < arc.rMax, `${zone.id} has no radial inset`);
      // The touch target is unchanged: the centre still resolves, and so do the edges.
      const nearEdge = fromPolar((arc.rMin + arc.rMax) / 2, zone.a0 + 0.4, arc.origin);
      assert.equal(resolveZone(nearEdge.x, nearEdge.y, arcs, { mode: 'strict' })?.zone.id, zone.id);
    }
  }
});

test('the system keyboard surface leaves room above the arcs for suggestions', () => {
  // The arcs are anchored near the bottom and sized from the width, so raising the anchor
  // for thumb comfort eats the space the suggestion strip needs. Raising one without the
  // other pushed the strip off the top of a 196dp keyboard.
  const model = layout();
  const IME = { w: 384, h: 220 }; // the Android host's surface, in CSS px
  const arcs = arcsFor(model, IME);
  const top = Math.min(...arcs.map((a) => a.origin.y - a.rMax));

  assert.ok(top >= 40, `only ${top.toFixed(0)}px above the arcs; the strip needs ~34`);
  assert.ok(
    IME.h - Math.max(...arcs.map((a) => a.origin.y)) >= 20,
    'the arcs should clear the bottom edge, where the navigation bar lives',
  );
  // Height must not be what limits the arcs — that means the surface is too short and the
  // targets have silently shrunk.
  const byGap = Math.abs(model.settings.rightOrigin[0] - model.settings.leftOrigin[0]) * IME.w * 0.5;
  const byWidth = model.settings.outerRadiusFrac * IME.w;
  assert.ok(
    arcs[0].rMax >= Math.min(byGap, byWidth) - 0.01,
    'arc radius is being clamped by available height, not by arc separation',
  );
});
