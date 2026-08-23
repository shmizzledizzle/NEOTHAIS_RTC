#!/usr/bin/env node
/**
 * Gesture-collision audit for a NEOTHAIS layout.
 *
 * With angular zone sectors, a cardinal flick and a chord sweep can be the *same physical
 * motion*. Whether they collide is pure geometry: at a zone's mid-angle, a flick direction
 * is either mostly RADIAL (across the arc band — unambiguous) or mostly TANGENTIAL (along
 * the arc, straight into the neighbouring zone — ambiguous with a chord).
 *
 * A flick is unreachable in practice when all three hold:
 *   - it is strongly tangential at its zone (|d . tangent| above --threshold), and
 *   - a chord is defined from that zone in the same direction along the arc, and
 *   - the token it carries is not reachable by some other gesture.
 *
 * Usage:  node tools/audit-collisions.mjs [layout.json ...] [--threshold 0.7] [--json]
 */

import { readFileSync } from 'node:fs';
import { parseLayout, auditCoverage, FLICK_DIRECTIONS } from '../src/layout.js';

const DEG = Math.PI / 180;

/** Screen-space unit vectors for each cardinal flick. */
const SCREEN = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

/**
 * How tangential is flick `dir` at a zone whose mid-angle is `theta`?
 * @returns {{tangential:number, radial:number, toward:1|-1}} `toward` is the direction
 *   along the arc (+1 = increasing sweep angle) that this flick pushes.
 */
export function alignment(theta, dir) {
  // Screen position is origin + r*(cos t, -sin t), so d/dt gives the tangent.
  const tangent = [-Math.sin(theta * DEG), -Math.cos(theta * DEG)];
  const radial = [Math.cos(theta * DEG), -Math.sin(theta * DEG)];
  const d = SCREEN[dir];
  const dotT = d[0] * tangent[0] + d[1] * tangent[1];
  const dotR = d[0] * radial[0] + d[1] * radial[1];
  return { tangential: Math.abs(dotT), radial: Math.abs(dotR), toward: dotT >= 0 ? 1 : -1 };
}

export function auditCollisions(layout, threshold = 0.7) {
  const coverage = auditCoverage(layout);

  // Which zones can a chord be swept to from each zone, and in which arc direction?
  const chordDir = new Map(); // `${zoneId}:${+1|-1}` -> chord
  for (const chord of layout.chords) {
    const from = layout.zonesById.get(chord.sequence[0]);
    const to = layout.zonesById.get(chord.sequence[chord.sequence.length - 1]);
    const dir = Math.sign(to.index - from.index);
    if (dir !== 0) chordDir.set(`${from.id}:${dir}`, chord);
  }

  // Every placement of every token, and whether a chord shadows it.
  const placements = new Map(); // token -> [{where, shadowedBy|null, tangential}]
  const add = (token, where, shadowedBy, tangential) => {
    if (!placements.has(token)) placements.set(token, []);
    placements.get(token).push({ where, shadowedBy, tangential });
  };

  for (const zone of layout.zones) {
    const mid = (zone.a0 + zone.a1) / 2;
    add(zone.tap, `${zone.id} tap`, null, 0);
    for (const dir of FLICK_DIRECTIONS) {
      const mapping = zone.flicks[dir];
      if (!mapping) continue;
      const al = alignment(mid, dir);
      const shadowedBy = al.tangential >= threshold ? chordDir.get(`${zone.id}:${al.toward}`) ?? null : null;
      add(mapping.token, `${zone.id} flick-${dir}`, shadowedBy, al.tangential);
    }
  }
  // A chord is itself a way to produce its output.
  for (const chord of layout.chords) add(chord.output, `chord ${chord.sequence.join('>')}`, null, 0);

  const findings = [];
  for (const [token, spots] of placements) {
    for (const spot of spots) {
      if (!spot.shadowedBy) continue;
      // Only a placement that is NOT itself shadowed counts as a real alternative.
      const alternatives = spots.filter((s) => s !== spot && !s.shadowedBy).map((s) => s.where);
      findings.push({
        zone: spot.where.split(' ')[0],
        dir: spot.where.split('flick-')[1] ?? '-',
        token,
        tangential: spot.tangential,
        chord: spot.shadowedBy.sequence.join('>'),
        output: spot.shadowedBy.output,
        alternative: alternatives.length ? alternatives.join(', ') : null,
        severity: alternatives.length ? 'shadowed' : 'unreachable',
      });
    }
  }

  findings.sort((a, b) => (a.severity === b.severity ? b.tangential - a.tangential : a.severity === 'unreachable' ? -1 : 1));
  return { findings, coverage };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const tIdx = args.indexOf('--threshold');
  const threshold = tIdx === -1 ? 0.7 : Number(args[tIdx + 1]);
  const files = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--threshold');
  if (files.length === 0) files.push('neothais_layout.json');

  const report = {};
  let unreachable = 0;

  for (const file of files) {
    const layout = parseLayout(JSON.parse(readFileSync(file, 'utf8')));
    const { findings } = auditCollisions(layout, threshold);
    report[file] = findings;
    unreachable += findings.filter((f) => f.severity === 'unreachable').length;

    if (asJson) continue;

    console.log(`\n${file}  (${layout.name} v${layout.version})`);
    if (!findings.length) {
      console.log('  no flick/chord collisions above threshold — every flick is reachable');
      continue;
    }
    const pad = (s, n) => String(s).padEnd(n);
    console.log(`  ${pad('zone', 6)}${pad('flick', 8)}${pad('token', 12)}${pad('tang.', 7)}${pad('shadowed by', 14)}status`);
    for (const f of findings) {
      const status = f.severity === 'unreachable' ? 'UNREACHABLE' : `also via ${f.alternative}`;
      console.log(
        `  ${pad(f.zone, 6)}${pad(f.dir, 8)}${pad(f.token, 12)}${pad(f.tangential.toFixed(2), 7)}` +
          `${pad(`${f.chord} "${f.output}"`, 14)}${status}`,
      );
    }
  }

  if (asJson) console.log(JSON.stringify(report, null, 2));
  process.exitCode = unreachable > 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
