/**
 * NEOTHAIS RTC — polar geometry (spec §2.1, §7.2)
 *
 * Two coordinate systems are in play. Keeping them straight is most of the work:
 *
 *  - SCREEN space: +x right, +y DOWN (CSS/canvas convention). Pointer events arrive here.
 *    Flick directions are named in screen space, so "up" really means toward the top
 *    of the display (spec §4.1's CalculateCardinalDirection).
 *
 *  - ARC space: polar (r, theta) about a thumb origin, theta measured counter-clockwise
 *    from +x with y UP (math convention). This is the frame the spec's angle_range values
 *    live in: 15deg sweeps right-and-low, 105deg sweeps straight up. Zone membership,
 *    chord traversal and the symbol wheel all reason here.
 *
 * Everything in this module is pure — no DOM, no state — so the whole spatial model is
 * unit-testable without a browser.
 */

export const DEG = Math.PI / 180;

/** Screen point -> polar about `origin`, in ARC space. theta is normalised to [0, 360). */
export function toPolar(x, y, origin) {
  const dx = x - origin.x;
  const dy = origin.y - y; // flip: screen y grows downward, arc space grows upward
  const r = Math.hypot(dx, dy);
  let theta = Math.atan2(dy, dx) / DEG;
  if (theta < 0) theta += 360;
  return { r, theta };
}

/** Polar in ARC space -> screen point. Inverse of `toPolar`. */
export function fromPolar(r, theta, origin) {
  return {
    x: origin.x + r * Math.cos(theta * DEG),
    y: origin.y - r * Math.sin(theta * DEG),
  };
}

/** Signed shortest angular distance from `a` to `b`, in (-180, 180]. */
export function angleDelta(a, b) {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/** Normalise to [0, 360). */
export function normalizeAngle(a) {
  const n = a % 360;
  return n < 0 ? n + 360 : n;
}

/** Is `theta` inside the half-open sweep [a0, a1)? Handles wrap-around ranges. */
export function inAngularRange(theta, a0, a1) {
  const t = normalizeAngle(theta);
  const lo = normalizeAngle(a0);
  const span = normalizeAngle(a1 - a0) || 360;
  return normalizeAngle(t - lo) < span;
}

/**
 * Resolve the concrete pixel geometry of both thumb arcs for a given surface size.
 *
 * The spec quotes radii twice and inconsistently (45-95mm vs 18-38% of screen width);
 * a 45mm inner radius is roughly a fifth of a phone's *height*, which would push the
 * inner boundary off the keyboard. We honour the percentage form by default and keep
 * the millimetre form available via `radius_mode: "mm"` for devices that report a
 * trustworthy pixel density. See IMPLEMENTATION_NOTES.md.
 *
 * @param {{w:number,h:number,dpi?:number}} viewport surface size in CSS px
 * @param {object} settings normalised arc_settings
 * @param {Array<object>} zones normalised zone models (carry `side`)
 * @returns {Array<object>} one arc descriptor per side
 */
export function computeArcs(viewport, settings, zones) {
  const { w, h } = viewport;

  let rMin;
  let rMax;
  if (settings.radiusMode === 'mm' && viewport.dpi) {
    const pxPerMm = viewport.dpi / 25.4;
    rMin = settings.innerRadiusMm * pxPerMm;
    rMax = settings.outerRadiusMm * pxPerMm;
  } else {
    rMin = settings.innerRadiusFrac * w;
    rMax = settings.outerRadiusFrac * w;
  }

  // Never let an arc grow taller than the surface it has to live on, and never let the
  // two arcs collide in the middle of the screen.
  // Use the higher origin (smaller y) so whichever arc has least headroom constrains both.
  const originY = Math.min(settings.leftOrigin[1], settings.rightOrigin[1]) * h;
  const verticalHeadroom = originY - 8;
  const halfGap = Math.abs(settings.rightOrigin[0] - settings.leftOrigin[0]) * w * 0.5;
  rMax = Math.max(rMin + 24, Math.min(rMax, verticalHeadroom, halfGap));

  const band = rMax - rMin;

  return ['left', 'right'].map((side) => {
    const norm = side === 'left' ? settings.leftOrigin : settings.rightOrigin;
    const arcZones = zones.filter((z) => z.side === side);
    const sweep = arcZones.reduce(
      (acc, z) => ({ a0: Math.min(acc.a0, z.a0), a1: Math.max(acc.a1, z.a1) }),
      { a0: Infinity, a1: -Infinity },
    );
    return {
      side,
      origin: { x: norm[0] * w, y: norm[1] * h },
      rMin,
      rMax,
      band,
      a0: sweep.a0,
      a1: sweep.a1,
      zones: arcZones,
      // How far the finger may drift radially and still count as travelling *along*
      // the arc rather than flicking off it (spec §4.2 vs §4.1 disambiguation).
      chordDrift: band * settings.chordRadialDriftFrac,
      // Drawn geometry only. Hit testing uses the full sector, so the gutter costs no
      // accuracy — it exists so each primary letter reads as its own key with its own
      // ring of flick hints, rather than running flush into its neighbour.
      gapDeg: settings.zoneGapDeg,
      insetPx: settings.zoneInsetPx,
      hit: {
        rMin: rMin * settings.hitSlopInnerFrac,
        rMax: rMax * settings.hitSlopOuterFrac,
      },
      drag: {
        rMin: rMin * settings.dragSlopInnerFrac,
        rMax: rMax * settings.dragSlopOuterFrac,
      },
    };
  });
}

/**
 * Which zone (if any) sits under a screen point?
 *
 * @param {number} x
 * @param {number} y
 * @param {Array<object>} arcs from `computeArcs`
 * @param {{mode?: 'down'|'drag'|'strict'}} [opts] `down` = generous initial acquisition,
 *   `drag` = very generous, so a thumb sliding along the arc is not dropped mid-chord.
 * @returns {{zone:object, arc:object, polar:{r:number,theta:number}}|null}
 */
export function resolveZone(x, y, arcs, opts = {}) {
  const mode = opts.mode ?? 'down';
  let best = null;

  const boundsFor = (arc) => {
    if (mode === 'strict') return { rMin: arc.rMin, rMax: arc.rMax };
    if (mode === 'drag') return arc.drag;
    return arc.hit;
  };

  for (const arc of arcs) {
    const bounds = boundsFor(arc);
    const polar = toPolar(x, y, arc.origin);
    if (polar.r < bounds.rMin || polar.r > bounds.rMax) continue;

    const zone = arc.zones.find((z) => inAngularRange(polar.theta, z.a0, z.a1));
    if (!zone) continue;

    // Both arcs can legitimately claim a point in the middle of the screen once slop is
    // applied. Prefer the arc whose band the touch sits most squarely inside.
    const bandCenter = (arc.rMin + arc.rMax) / 2;
    const score = Math.abs(polar.r - bandCenter) / Math.max(arc.band, 1);
    if (!best || score < best.score) best = { zone, arc, polar, score };
  }

  if (!best) return null;
  return { zone: best.zone, arc: best.arc, polar: best.polar };
}

/**
 * Cardinal direction of a flick, in SCREEN space. Ported verbatim from spec §5.2's
 * `CalculateCardinalDirection` (which is already correct for y-down screen coords).
 */
export function screenFlickDirection(dx, dy) {
  const angle = Math.atan2(dy, dx) / DEG;
  if (angle >= -45 && angle < 45) return 'right';
  if (angle >= 45 && angle < 135) return 'down';
  if (angle >= -135 && angle < -45) return 'up';
  return 'left';
}

/** Screen-space unit vectors for the four cardinal flicks. */
const SCREEN_DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

/**
 * How much a cardinal flick at sweep angle `theta` runs *along* the arc versus *across* it.
 *
 * A tangential flick is the same physical motion as a chord sweep into the neighbouring
 * zone; a radial one cannot be confused with anything. Used by the collision audit to find
 * unreachable gestures, and by the engine to decide which flicks are safe to resolve early
 * (before touch-up) for auto-repeat.
 *
 * @returns {{tangential:number, radial:number, toward:1|-1}} `toward` is the direction
 *   along the arc that this flick pushes (+1 = increasing sweep angle).
 */
export function screenFlickAlignment(theta, dir) {
  const tangent = [-Math.sin(theta * DEG), -Math.cos(theta * DEG)];
  const radial = [Math.cos(theta * DEG), -Math.sin(theta * DEG)];
  const d = SCREEN_DIRS[dir];
  const dotT = d[0] * tangent[0] + d[1] * tangent[1];
  const dotR = d[0] * radial[0] + d[1] * radial[1];
  return { tangential: Math.abs(dotT), radial: Math.abs(dotR), toward: dotT >= 0 ? 1 : -1 };
}

/** SVG path for one annular sector (a zone), for the renderer. */
export function sectorPath(origin, rMin, rMax, a0, a1) {
  const p = (r, a) => fromPolar(r, a, origin);
  const outerStart = p(rMax, a0);
  const outerEnd = p(rMax, a1);
  const innerEnd = p(rMin, a1);
  const innerStart = p(rMin, a0);
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  // Sweeping counter-clockwise in arc space is clockwise on screen (y is flipped),
  // hence sweep-flag 0 outbound and 1 on the return leg.
  const n = (v) => v.toFixed(2);
  return [
    `M ${n(outerStart.x)} ${n(outerStart.y)}`,
    `A ${n(rMax)} ${n(rMax)} 0 ${large} 0 ${n(outerEnd.x)} ${n(outerEnd.y)}`,
    `L ${n(innerEnd.x)} ${n(innerEnd.y)}`,
    `A ${n(rMin)} ${n(rMin)} 0 ${large} 1 ${n(innerStart.x)} ${n(innerStart.y)}`,
    'Z',
  ].join(' ');
}

/**
 * The wedge as *drawn*, inset from the wedge as *touched*.
 *
 * Zones tile the arc exactly, which is right for hit testing and wrong for reading: with no
 * gutter the primary letters sit flush against each other and each zone's flick hints crowd
 * the boundary, so they look like they belong to whichever neighbour they are nearest.
 */
export function zoneVisual(arc, zone) {
  const gap = (arc.gapDeg ?? 0) / 2;
  const inset = arc.insetPx ?? 0;
  const width = zone.a1 - zone.a0;
  // Never let the gutter eat a narrow zone.
  const safeGap = Math.min(gap, width * 0.22);
  return {
    a0: zone.a0 + safeGap,
    a1: zone.a1 - safeGap,
    rMin: arc.rMin + inset,
    rMax: arc.rMax - inset,
  };
}

/** Screen offsets for where a flick hint sits relative to its zone centre. */
const HINT_DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

/**
 * Where a flick hint is drawn, and how far out it may sit.
 *
 * A zone is not square: it is thin across the arc band and thinner still along the arc. A
 * single spread for all four directions pushed the left/right hints past the sector edge,
 * where they collided with the neighbouring zone's hints — "x" from L4 landing on top of
 * "z" from L3, so neither could be read and the wrong one looked tappable. Budgeting each
 * direction against the sector's own extent in that direction keeps every hint inside the
 * zone it belongs to.
 *
 * Lives here rather than in the renderer so the result can be checked without a browser.
 */
export function hintSpread(arc, zone, dir, scale = 1, { confined = true } = {}) {
  // Unconfined: only one zone's hints are on screen, so nothing can be collided with and
  // the four letters can sit in a proper ring at a readable distance. This is what makes
  // "the letters arranged around the primary the way you swipe them" actually possible —
  // inside a 20-degree wedge the sideways slots are barely 12px from the centre, which no
  // amount of tuning will fit a legible hint into next to a legible primary letter.
  if (!confined) {
    return Math.min(Math.max(arc.band * 0.4, 18), 34) * scale;
  }

  const v = zoneVisual(arc, zone);
  const centre = sectorCentroid(arc.origin, v.rMin, v.rMax, v.a0, v.a1);
  const vec = HINT_DIRS[dir];
  const inside = (t) => {
    const p = toPolar(centre.x + vec[0] * t, centre.y + vec[1] * t, arc.origin);
    return p.r >= v.rMin && p.r <= v.rMax && inAngularRange(p.theta, v.a0, v.a1);
  };

  // Walk out to the sector edge by bisection rather than estimating it. A zone is a curved
  // wedge, so an offset in a straight screen direction can leave through the arc, through a
  // radial edge, or off the end of the whole sweep — an ellipse approximation of "room"
  // overshot all three, which is how hints ended up on their neighbours.
  let lo = 0;
  let hi = arc.band;
  if (!inside(1)) return 0;
  for (let i = 0; i < 18; i += 1) {
    const midpoint = (lo + hi) / 2;
    if (inside(midpoint)) lo = midpoint;
    else hi = midpoint;
  }

  // Sit inside that limit, a little further out as the lettering grows.
  return lo * Math.min(0.86, 0.66 * scale);
}

/** Screen position of a zone's flick hint, measured from the drawn wedge's centre. */
export function hintPosition(arc, zone, dir, scale = 1, opts) {
  const v = zoneVisual(arc, zone);
  const c = sectorCentroid(arc.origin, v.rMin, v.rMax, v.a0, v.a1);
  const vec = HINT_DIRS[dir];
  const spread = hintSpread(arc, zone, dir, scale, opts);
  return { x: c.x + vec[0] * spread, y: c.y + vec[1] * spread };
}

/** Visual centre of an annular sector — where the primary tap glyph is drawn. */
export function sectorCentroid(origin, rMin, rMax, a0, a1) {
  return fromPolar((rMin + rMax) / 2, (a0 + a1) / 2, origin);
}

/**
 * Build the radial pop-out wheel for a symbol layer (spec §4.3).
 *
 * The fan opens *outward* from the thumb origin — away from the hand — so the palm
 * never occludes the choices. Its centre is clamped to stay on-surface; because every
 * item angle is derived from the clamped centre, geometry and rendering cannot drift
 * apart.
 *
 * @returns {{center:{x:number,y:number}, baseAngle:number, span:number,
 *            deadZoneR:number, rings:Array<{items:string[], rInner:number, rOuter:number}>}}
 */
export function buildWheel(zone, arc, layerSpec, viewport, opts = {}) {
  const ringThickness = opts.ringThickness ?? 46;
  const deadZoneR = opts.deadZoneR ?? 30;
  const span = opts.span ?? 170;

  const rings = layerSpec.rings.map((ring, i) => ({
    items: ring.items.slice(),
    rInner: deadZoneR + i * ringThickness,
    rOuter: deadZoneR + (i + 1) * ringThickness,
  }));
  const reach = rings.length ? rings[rings.length - 1].rOuter : deadZoneR;

  const raw = sectorCentroid(arc.origin, arc.rMin, arc.rMax, zone.a0, zone.a1);
  const pad = 6;
  const center = {
    x: Math.min(Math.max(raw.x, reach + pad), Math.max(viewport.w - reach - pad, reach + pad)),
    y: Math.min(Math.max(raw.y, reach + pad), Math.max(viewport.h - reach - pad, reach + pad)),
  };

  return { center, baseAngle: (zone.a0 + zone.a1) / 2, span, deadZoneR, rings, zoneId: zone.id };
}

/**
 * Which wheel item is under a screen point?
 * @returns {{item:string, ring:number, index:number}|null} null = dead zone or outside (cancel)
 */
export function resolveWheelItem(x, y, wheel) {
  const { r, theta } = toPolar(x, y, wheel.center);
  if (r < wheel.deadZoneR) return null;

  const ring = wheel.rings.findIndex((g) => r >= g.rInner && r < g.rOuter);
  if (ring === -1) return null;

  const items = wheel.rings[ring].items;
  const start = wheel.baseAngle - wheel.span / 2;
  const offset = normalizeAngle(theta - start);
  if (offset >= wheel.span) return null;

  const index = Math.min(items.length - 1, Math.floor((offset / wheel.span) * items.length));
  return { item: items[index], ring, index };
}

/** Screen position of a wheel item's glyph — used by the renderer only. */
export function wheelItemPosition(wheel, ring, index) {
  const g = wheel.rings[ring];
  const start = wheel.baseAngle - wheel.span / 2;
  const step = wheel.span / g.items.length;
  return fromPolar((g.rInner + g.rOuter) / 2, start + step * (index + 0.5), wheel.center);
}
