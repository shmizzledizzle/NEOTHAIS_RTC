import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseLayout } from '../src/layout.js';
import { computeArcs, fromPolar } from '../src/geometry.js';
import { RTCInputProcessor } from '../src/engine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A representative portrait phone surface, in CSS px. */
export const VIEWPORT = { w: 390, h: 780 };

/** V1 is the README's literal mapping; V2 is the collision-free remap the demo ships. */
export const V1 = 'neothais_layout.json';
export const V2 = 'neothais_layout_v2.json';

export function rawLayout(file = V2) {
  return JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
}

export function layout(file = V2) {
  return parseLayout(rawLayout(file));
}

export function arcsFor(model, viewport = VIEWPORT) {
  return computeArcs(viewport, model.settings, model.zones);
}

export function arcOf(arcs, zoneId) {
  return arcs.find((a) => a.zones.some((z) => z.id === zoneId));
}

/**
 * Screen point inside a zone.
 * @param {number} rFrac 0 = inner boundary, 1 = outer boundary
 * @param {number} aFrac 0 = sweep start, 1 = sweep end
 */
export function pointIn(arcs, zoneId, rFrac = 0.5, aFrac = 0.5) {
  const arc = arcOf(arcs, zoneId);
  const zone = arc.zones.find((z) => z.id === zoneId);
  return fromPolar(arc.rMin + arc.band * rFrac, zone.a0 + zone.width * aFrac, arc.origin);
}

/** A processor wired to a fresh layout + geometry. */
export function processor(viewport = VIEWPORT, file = V2) {
  const model = layout(file);
  const arcs = arcsFor(model, viewport);
  const p = new RTCInputProcessor(model);
  p.setViewport(viewport);
  p.setArcs(arcs);
  return { p, model, arcs, viewport };
}

/** Collect every event of a gesture, given a list of [x, y, t] samples. */
export function stroke(p, samples, { poll = false } = {}) {
  const events = [];
  const [first, ...rest] = samples;
  events.push(...p.onTouchDown(first[0], first[1], first[2]));
  for (const [x, y, t] of rest.slice(0, -1)) {
    events.push(...p.onTouchMove(x, y, t));
    if (poll) events.push(...p.poll(t));
  }
  const last = rest.length ? rest[rest.length - 1] : first;
  if (rest.length) {
    events.push(...p.onTouchMove(last[0], last[1], last[2]));
    if (poll) events.push(...p.poll(last[2]));
  }
  events.push(...p.onTouchUp(last[0], last[1], last[2]));
  return events;
}

/** Concatenate committed text from an event list. */
export function committed(events) {
  return events.filter((e) => e.type === 'commit').map((e) => e.text).join('');
}

export function commands(events) {
  return events.filter((e) => e.type === 'command').map((e) => e.name);
}

/** Modifier-state events (SHIFT/CAPS are applied inside the engine, not emitted as commands). */
export function modifiers(events) {
  return events.filter((e) => e.type === 'modifier');
}

/** Interpolate `steps` samples between two points, spanning `ms`. */
export function drag(from, to, { t0 = 0, ms = 160, steps = 8 } = {}) {
  const out = [];
  for (let i = 0; i <= steps; i += 1) {
    const k = i / steps;
    out.push([from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k, t0 + Math.round(ms * k)]);
  }
  return out;
}
