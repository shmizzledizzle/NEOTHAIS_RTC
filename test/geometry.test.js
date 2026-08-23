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

  assert.equal(left.origin.x, 0.15 * VIEWPORT.w);
  assert.equal(left.origin.y, 0.92 * VIEWPORT.h);
  assert.equal(right.origin.x, 0.85 * VIEWPORT.w);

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
