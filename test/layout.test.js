import test from 'node:test';
import assert from 'node:assert/strict';

import { parseLayout, auditCoverage, LayoutError, classifyToken } from '../src/layout.js';
import { auditCollisions } from '../tools/audit-collisions.mjs';
import { rawLayout, layout, V1, V2 } from './helpers.js';

test('both shipped layouts parse cleanly', () => {
  for (const [file, name] of [[V1, 'NEOTHAIS_RTC_EN_V1'], [V2, 'NEOTHAIS_RTC_EN_V2_COLLISION_FREE']]) {
    const model = layout(file);
    assert.equal(model.name, name);
    assert.equal(model.zones.length, 8, 'spec §3.1 promises 8 primary targets');
    assert.equal(model.zones.filter((z) => z.side === 'left').length, 4);
    assert.equal(model.zones.filter((z) => z.side === 'right').length, 4);
  }
});

test('both layouts map the whole alphabet', () => {
  for (const file of [V1, V2]) {
    const audit = auditCoverage(layout(file));
    assert.deepEqual(audit.missing, [], `${file}: zero-prediction input (§1.5) needs full coverage`);
  }
});

test('V1 doubles letters up; V2 leaves the unusable slots empty instead', () => {
  assert.deepEqual(auditCoverage(layout(V1)).duplicated.map((d) => d.char).sort(), ['b', 'c', 'v', 'w', 'x']);
  // V2's spare slots are the ones a chord sweep would always win, so filling them with a
  // duplicate only advertises a gesture that cannot fire. They are left null.
  assert.deepEqual(auditCoverage(layout(V2)).duplicated, []);
});

test('V2 offers no flick that a chord would steal', () => {
  // The x-on-L4 failure: the map said "x", the motion was the L4>L3 sweep, and it typed
  // "in". Any shadowed placement is a promise the keyboard cannot keep.
  const shadowed = auditCollisions(layout(V2)).findings;
  assert.deepEqual(shadowed, [], 'V2 must have no shadowed flicks at all, not merely no unreachable ones');
});

test('both layouts keep the same eight primary taps', () => {
  for (const file of [V1, V2]) {
    const taps = layout(file).zones.map((z) => z.tap).sort().join('');
    assert.equal(taps, 'aehinost', 'E-T-A-O-I-N-S-H per §3');
  }
});

test('V2 has no unreachable gestures; V1 has the ones it was written to fix', () => {
  const v2 = auditCollisions(layout(V2)).findings.filter((f) => f.severity === 'unreachable');
  assert.deepEqual(v2, [], 'V2 must have every token reachable by some collision-free gesture');

  const v1 = auditCollisions(layout(V1)).findings.filter((f) => f.severity === 'unreachable');
  const lost = v1.map((f) => f.token).sort();
  assert.deepEqual(lost, ['d', 'k', 'u'], 'the collisions V2 exists to resolve');
});

test('V2 keeps every zone assignment inside the zone it came from in V1', () => {
  // The remap only swaps directions within a zone, so thumb muscle memory carries over.
  const tokensOf = (model) =>
    new Map(model.zones.map((z) => [z.id, new Set(Object.values(z.flicks).filter(Boolean).map((f) => f.token))]));
  const v1 = tokensOf(layout(V1));
  const v2 = tokensOf(layout(V2));
  const moved = [];
  for (const [zoneId, tokens] of v2) {
    for (const token of tokens) if (!v1.get(zoneId).has(token)) moved.push(`${zoneId}:${token}`);
  }
  assert.deepEqual(moved.sort(), [], 'V2 only reorders directions within a zone');
});

test('V2 changes only the directions it has to', () => {
  const v1 = layout(V1);
  const v2 = layout(V2);
  const changed = [];
  for (const zone of v2.zones) {
    const before = v1.zonesById.get(zone.id);
    for (const dir of ['up', 'right', 'down', 'left']) {
      const a = before.flicks[dir]?.token ?? null;
      const b = zone.flicks[dir]?.token ?? null;
      if (a !== b) changed.push(`${zone.id}.${dir}: ${a} -> ${b}`);
    }
  }
  assert.deepEqual(changed.sort(), [
    'L1.down: c -> u',
    'L1.up: u -> null',
    'L4.down: x -> k',
    'L4.right: k -> null',
    'R1.up: w -> BACKSPACE',
    'R2.down: b -> d',
    'R2.left: d -> null',
    'R3.left: SPACE -> null',
    'R4.down: v -> er',
    'R4.left: x -> w',
    'R4.right: er -> x',
    'R4.up: w -> null',
  ]);
});

test('zones are ordered by sweep angle within each arc', () => {
  const model = layout();
  const right = model.zones.filter((z) => z.side === 'right').sort((a, b) => a.index - b.index);
  assert.deepEqual(right.map((z) => z.id), ['R1', 'R2', 'R3', 'R4']);
});

test('token classification separates text, commands and layers', () => {
  assert.deepEqual(classifyToken('a'), { kind: 'text', text: 'a' });
  assert.deepEqual(classifyToken('th'), { kind: 'text', text: 'th' });
  assert.deepEqual(classifyToken('BACKSPACE'), { kind: 'command', name: 'BACKSPACE' });
  assert.deepEqual(classifyToken('NUM_LAYER'), { kind: 'layer', name: 'NUM_LAYER' });
  assert.equal(classifyToken('FLARGLE').kind, 'unknown');
});

test('rejects overlapping zones on the same arc', () => {
  const raw = rawLayout();
  raw.left_arc_zones[1].angle_range = [30, 60];
  assert.throws(() => parseLayout(raw), (err) => {
    assert.ok(err instanceof LayoutError);
    assert.match(err.message, /overlaps/);
    return true;
  });
});

test('rejects an unknown command token', () => {
  const raw = rawLayout();
  raw.left_arc_zones[0].flicks.up = 'LAUNCH_ROCKET';
  assert.throws(() => parseLayout(raw), /unknown command token/);
});

test('rejects a chord that spans both thumb arcs', () => {
  const raw = rawLayout();
  raw.chords.push({ sequence: ['L1', 'R1'], output: 'ah' });
  assert.throws(() => parseLayout(raw), /cannot span both thumb arcs/);
});

test('rejects a flick that opens an undefined layer', () => {
  const raw = rawLayout();
  delete raw.layers.PUNCT;
  assert.throws(() => parseLayout(raw), /opens layer "PUNCT" which is not defined/);
});

test('rejects conflicting chord definitions', () => {
  const raw = rawLayout();
  raw.chords.push({ sequence: ['R3', 'R1'], output: 'zz' });
  assert.throws(() => parseLayout(raw), /conflicting chord definitions/);
});

test('rejects an inverted angle range', () => {
  const raw = rawLayout();
  raw.right_arc_zones[0].angle_range = [97.5, 75];
  assert.throws(() => parseLayout(raw), /must exceed start/);
});

test('all bigrams promised in §1.4 have a chord', () => {
  const outputs = new Set(layout().chords.map((c) => c.output));
  for (const bigram of ['th', 'he', 'in', 'er', 'an', 'on', 'st']) {
    assert.ok(outputs.has(bigram), `missing chord for "${bigram}"`);
  }
});

test('the punctuation layer reaches the everyday symbols', () => {
  for (const file of [V1, V2]) {
    const items = new Set(layout(file).layers.PUNCT.rings.flatMap((r) => r.items));
    for (const ch of ['=', '.', ',', '?', '!', '-', ':', "'"]) {
      assert.ok(items.has(ch), `${file}: PUNCT is missing ${ch}`);
    }
  }
});
