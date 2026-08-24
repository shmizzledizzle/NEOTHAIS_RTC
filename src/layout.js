/**
 * NEOTHAIS RTC — layout config parser, validator and auditor (spec §7.1)
 *
 * Turns the on-disk `neothais_layout.json` into a normalised, validated model the
 * geometry and engine modules consume. Validation is strict and loud: a keyboard that
 * silently drops a letter because of a typo'd angle range is worse than one that
 * refuses to load.
 */

/** Tokens that act on the editor rather than emitting literal text. */
export const COMMANDS = new Set(['SHIFT', 'CAPS', 'SPACE', 'BACKSPACE', 'ENTER', 'TAB']);

/** Tokens that open a radial pop-out layer. */
export const LAYERS = new Set(['NUM_LAYER', 'PUNCT']);

export const FLICK_DIRECTIONS = ['up', 'right', 'down', 'left'];

const DEFAULT_SETTINGS = {
  leftOrigin: [0.15, 0.92],
  rightOrigin: [0.85, 0.92],
  innerRadiusMm: 45,
  outerRadiusMm: 95,
  innerRadiusFrac: 0.18,
  outerRadiusFrac: 0.38,
  radiusMode: 'fraction',
  flickThresholdPx: 32,
  flickCertainPx: 44,
  flickMinVelocity: 0.08,
  tapTimeoutMs: 150,
  chordTimeoutMs: 280,
  longPressMs: 350,
  doubleTapMs: 280,
  flickTimeoutMs: 0,
  zoneGapDeg: 2.6,
  zoneInsetPx: 2,
  chordRadialDriftFrac: 0.3,
  chordAngularFrac: 0.8,
  hitSlopInnerFrac: 0.7,
  hitSlopOuterFrac: 1.3,
  dragSlopInnerFrac: 0.45,
  dragSlopOuterFrac: 1.9,
  sequentialSlideFallback: false,
  doubleTapShift: false,
  repeatDelayMs: 340,
  repeatIntervalMs: 62,
  repeatMinIntervalMs: 26,
  repeatableCommands: ['BACKSPACE'],
  uiScale: 1,
};

const SETTING_KEYS = {
  left_origin_normalized: 'leftOrigin',
  right_origin_normalized: 'rightOrigin',
  inner_radius_mm: 'innerRadiusMm',
  outer_radius_mm: 'outerRadiusMm',
  inner_radius_frac: 'innerRadiusFrac',
  outer_radius_frac: 'outerRadiusFrac',
  radius_mode: 'radiusMode',
  flick_threshold_px: 'flickThresholdPx',
  flick_certain_px: 'flickCertainPx',
  flick_min_velocity: 'flickMinVelocity',
  tap_timeout_ms: 'tapTimeoutMs',
  chord_timeout_ms: 'chordTimeoutMs',
  long_press_ms: 'longPressMs',
  double_tap_ms: 'doubleTapMs',
  flick_timeout_ms: 'flickTimeoutMs',
  zone_gap_deg: 'zoneGapDeg',
  zone_inset_px: 'zoneInsetPx',
  chord_radial_drift_frac: 'chordRadialDriftFrac',
  chord_angular_frac: 'chordAngularFrac',
  hit_slop_inner_frac: 'hitSlopInnerFrac',
  hit_slop_outer_frac: 'hitSlopOuterFrac',
  drag_slop_inner_frac: 'dragSlopInnerFrac',
  drag_slop_outer_frac: 'dragSlopOuterFrac',
  sequential_slide_fallback: 'sequentialSlideFallback',
  double_tap_shift: 'doubleTapShift',
  repeat_delay_ms: 'repeatDelayMs',
  repeat_interval_ms: 'repeatIntervalMs',
  repeat_min_interval_ms: 'repeatMinIntervalMs',
  repeatable_commands: 'repeatableCommands',
  ui_scale: 'uiScale',
};

export class LayoutError extends Error {
  constructor(problems) {
    super(`Invalid NEOTHAIS layout:\n  - ${problems.join('\n  - ')}`);
    this.name = 'LayoutError';
    this.problems = problems;
  }
}

/** Classify a mapping token from the config. */
export function classifyToken(token) {
  if (typeof token !== 'string' || token === '') return { kind: 'none' };
  if (COMMANDS.has(token)) return { kind: 'command', name: token };
  if (LAYERS.has(token)) return { kind: 'layer', name: token };
  if (/^[A-Z_]+$/.test(token)) return { kind: 'unknown', name: token };
  return { kind: 'text', text: token };
}

/**
 * Parse and validate a raw layout object.
 * @param {object} raw parsed JSON
 * @returns {object} normalised layout model
 * @throws {LayoutError}
 */
export function parseLayout(raw) {
  const problems = [];
  if (!raw || typeof raw !== 'object') throw new LayoutError(['layout is not an object']);

  const settings = { ...DEFAULT_SETTINGS };
  const rawSettings = raw.arc_settings ?? {};
  for (const [jsonKey, key] of Object.entries(SETTING_KEYS)) {
    if (rawSettings[jsonKey] !== undefined) settings[key] = rawSettings[jsonKey];
  }
  for (const key of ['innerRadiusFrac', 'outerRadiusFrac']) {
    if (!(settings[key] > 0 && settings[key] < 1)) problems.push(`arc_settings.${key} must be in (0,1)`);
  }
  if (settings.innerRadiusFrac >= settings.outerRadiusFrac) {
    problems.push('inner_radius_frac must be smaller than outer_radius_frac');
  }
  if (settings.flickThresholdPx <= 0) problems.push('flick_threshold_px must be positive');

  const zones = [];
  for (const [side, key] of [['left', 'left_arc_zones'], ['right', 'right_arc_zones']]) {
    const list = raw[key];
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`${key} must be a non-empty array`);
      continue;
    }
    for (const z of list) {
      const id = z?.zone_id;
      if (typeof id !== 'string' || !id) {
        problems.push(`${key}: a zone is missing zone_id`);
        continue;
      }
      const range = z.angle_range;
      if (!Array.isArray(range) || range.length !== 2 || !range.every((v) => Number.isFinite(v))) {
        problems.push(`${id}: angle_range must be [start, end] numbers`);
        continue;
      }
      const [a0, a1] = range;
      if (a1 <= a0) problems.push(`${id}: angle_range end (${a1}) must exceed start (${a0})`);
      if (typeof z.tap_char !== 'string' || z.tap_char === '') {
        problems.push(`${id}: tap_char is required`);
      }

      const flicks = {};
      for (const dir of FLICK_DIRECTIONS) {
        const token = z.flicks?.[dir];
        if (token === undefined || token === null || token === '') {
          flicks[dir] = null;
          continue;
        }
        const cls = classifyToken(token);
        if (cls.kind === 'unknown') {
          problems.push(`${id}.flicks.${dir}: unknown command token "${token}"`);
          flicks[dir] = null;
        } else {
          flicks[dir] = { token, ...cls };
        }
      }

      zones.push({
        id,
        side,
        a0,
        a1,
        width: a1 - a0,
        tap: z.tap_char,
        tapToken: classifyToken(z.tap_char),
        flicks,
      });
    }
  }

  const ids = zones.map((z) => z.id);
  const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupIds.length) problems.push(`duplicate zone_id(s): ${[...new Set(dupIds)].join(', ')}`);

  // Zones on the same arc must not overlap, or zone resolution becomes order-dependent.
  for (const side of ['left', 'right']) {
    const sorted = zones.filter((z) => z.side === side).sort((a, b) => a.a0 - b.a0);
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i].a0 < sorted[i - 1].a1 - 1e-9) {
        problems.push(
          `${side} arc: ${sorted[i - 1].id} [${sorted[i - 1].a0},${sorted[i - 1].a1}] overlaps ` +
            `${sorted[i].id} [${sorted[i].a0},${sorted[i].a1}]`,
        );
      }
    }
  }

  // Positional index within each arc, ordered by sweep angle. Chord matching uses it to
  // tell a monotonic sweep from a thumb that wandered back and forth.
  for (const side of ['left', 'right']) {
    zones
      .filter((z) => z.side === side)
      .sort((a, b) => a.a0 - b.a0)
      .forEach((z, i) => {
        z.index = i;
      });
  }

  const byId = new Map(zones.map((z) => [z.id, z]));

  const chords = [];
  for (const c of raw.chords ?? []) {
    const seq = c?.sequence;
    if (!Array.isArray(seq) || seq.length < 2) {
      problems.push(`chord ${JSON.stringify(c?.sequence)}: sequence needs at least 2 zones`);
      continue;
    }
    const unknown = seq.filter((id) => !byId.has(id));
    if (unknown.length) {
      problems.push(`chord ${seq.join('>')}: unknown zone(s) ${unknown.join(', ')}`);
      continue;
    }
    const sides = new Set(seq.map((id) => byId.get(id).side));
    if (sides.size > 1) {
      problems.push(`chord ${seq.join('>')}: cannot span both thumb arcs in one stroke`);
      continue;
    }
    if (typeof c.output !== 'string' || c.output === '') {
      problems.push(`chord ${seq.join('>')}: output is required`);
      continue;
    }
    chords.push({
      sequence: seq.slice(),
      output: c.output,
      key: chordKey(seq),
    });
  }

  const chordKeys = chords.map((c) => c.key);
  const dupChords = chordKeys.filter((k, i) => chordKeys.indexOf(k) !== i);
  if (dupChords.length) {
    problems.push(`conflicting chord definitions: ${[...new Set(dupChords)].join(', ')}`);
  }

  const layers = {};
  for (const [name, spec] of Object.entries(raw.layers ?? {})) {
    if (!LAYERS.has(name)) {
      problems.push(`layers.${name}: not a recognised layer name`);
      continue;
    }
    const rings = spec?.rings;
    if (!Array.isArray(rings) || rings.length === 0) {
      problems.push(`layers.${name}: rings must be a non-empty array`);
      continue;
    }
    const parsedRings = [];
    for (const ring of rings) {
      if (!Array.isArray(ring?.items) || ring.items.length === 0) {
        problems.push(`layers.${name}: every ring needs a non-empty items array`);
        continue;
      }
      parsedRings.push({ items: ring.items.map(String) });
    }
    layers[name] = { label: spec.label ?? name, rings: parsedRings };
  }
  // Any layer a flick can reach must actually exist.
  for (const z of zones) {
    for (const dir of FLICK_DIRECTIONS) {
      const f = z.flicks[dir];
      if (f?.kind === 'layer' && !layers[f.name]) {
        problems.push(`${z.id}.flicks.${dir} opens layer "${f.name}" which is not defined`);
      }
    }
  }
  if (!layers.NUM_LAYER) {
    problems.push('layers.NUM_LAYER is required — it backs the long-press symbol overlay (§4.3)');
  }

  if (problems.length) throw new LayoutError(problems);

  const chordIndex = new Map(chords.map((c) => [c.key, c]));

  return {
    name: raw.layout_name ?? 'UNNAMED',
    version: raw.version ?? '0.0.0',
    settings,
    zones,
    zonesById: byId,
    chords,
    chordIndex,
    layers,
  };
}

/**
 * How readily a swipe counts as a flick rather than a tap.
 *
 * Distance is the only dependable discriminator. Speed is not: a tap is *quick*, so a thumb
 * rolling 30px during one has a higher velocity than a slow deliberate swipe of 50px. The
 * first attempt gated on speed and swallowed ordinary swipes — a 40px swipe on O read as a
 * tap unless it was thrown in under 180ms.
 *
 * Which leaves a genuine trade rather than a right answer: a low threshold catches every
 * intended swipe and occasionally fires on a rolled tap, a high one does the reverse. So it
 * is a setting, and these are the useful points on it.
 */
export const SENSITIVITY = {
  precise: { flickThresholdPx: 38, flickCertainPx: 50, flickMinVelocity: 0.15 },
  balanced: { flickThresholdPx: 32, flickCertainPx: 44, flickMinVelocity: 0.08 },
  easy: { flickThresholdPx: 26, flickCertainPx: 30, flickMinVelocity: 0 },
};

/** Stable lookup key for a chord: the zone path it sweeps. */
export function chordKey(sequence) {
  return sequence.join('>');
}

/**
 * Report which letters of the alphabet are reachable, and how.
 *
 * The spec promises deterministic, autocorrect-free input (§1.5) — which is only true if
 * every letter has a gesture. This is the check that keeps that promise honest.
 */
export function auditCoverage(layout, alphabet = 'abcdefghijklmnopqrstuvwxyz') {
  const reach = new Map();
  const note = (ch, how) => {
    if (!reach.has(ch)) reach.set(ch, []);
    reach.get(ch).push(how);
  };

  for (const z of layout.zones) {
    if (z.tapToken.kind === 'text' && z.tapToken.text.length === 1) note(z.tapToken.text, `${z.id} tap`);
    for (const dir of FLICK_DIRECTIONS) {
      const f = z.flicks[dir];
      if (f?.kind === 'text' && f.text.length === 1) note(f.text, `${z.id} flick-${dir}`);
    }
  }

  const missing = [...alphabet].filter((ch) => !reach.has(ch));
  const duplicated = [...reach.entries()]
    .filter(([, hows]) => hows.length > 1)
    .map(([ch, hows]) => ({ char: ch, via: hows }));

  return { reach, missing, duplicated, complete: missing.length === 0 };
}

/** Fetch + parse a layout (browser). */
export async function loadLayout(url = './neothais_layout.json') {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Failed to fetch layout ${url}: HTTP ${res.status}`);
  return parseLayout(await res.json());
}
