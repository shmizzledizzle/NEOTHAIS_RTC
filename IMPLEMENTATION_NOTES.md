# NEOTHAIS RTC — implementation notes

Everything the working prototype does differently from `README.md`, and why. The README is
treated as the specification; this file is the engineering log against it.

Each item is reproducible: the unit suite (`npm test`, 62 tests) encodes the resolved
behaviour, and `node tools/audit-collisions.mjs` re-derives the layout findings from
geometry rather than from opinion.

---

## 1. The layout, as specified, makes five gestures unreachable

This is the significant finding, and it is geometric rather than a matter of taste.

Zones are angular sectors around a thumb origin. So at any given zone, a screen-cardinal
flick direction is either mostly **radial** (across the arc band — a motion no chord can
imitate) or mostly **tangential** (along the arc, straight into the neighbouring zone —
the exact motion of a chord sweep). Where a tangential flick coincides with a defined
chord, the two gestures are physically identical and one of them has to lose.

```
$ node tools/audit-collisions.mjs neothais_layout.json

  zone  flick   token       tang.  shadowed by   status
  L4    right   k           1.00   L4>L2 "on"    UNREACHABLE
  R1    left    BACKSPACE   1.00   R1>R4 "he"    UNREACHABLE
  R2    left    d           0.95   R2>R3 "st"    UNREACHABLE
  L1    up      u           0.90   L1>L2 "an"    UNREACHABLE
  R4    up      w           0.90   R4>R3 "er"    also via R1 flick-up
  R3    left    SPACE       0.75   R3>R4 "te"    also via R1 flick-down
  R3    right   th          0.75   R3>R1 "th"    also via chord R3>R1
```

`k`, `d`, `u` and **backspace** have no other gesture, so in the literal V1 layout they
cannot be typed at all. That is not a tuning problem; a keyboard missing three letters and
its delete key is unusable.

**Resolution.** `neothais_layout_v2.json` moves every uniquely-reachable token onto a
radial flick and leaves the tangential slots for letters that are already reachable
elsewhere. It is the shipped default; V1 is kept for comparison and is selectable in the
demo. The remap is deliberately conservative — **no token changes zone**, so the frequency
reasoning of §3 and any thumb muscle memory carry over. Only the direction within a zone
changes:

| zone | V1 | V2 |
| :--- | :--- | :--- |
| L1 | ↑ u, ↓ c | ↑ c, ↓ **u** |
| L4 | → k, ↓ x | → x, ↓ **k** |
| R1 | ↑ w | ↑ **backspace** (w moves to R4) |
| R2 | ↓ b, ← d | ↓ **d**, ← b |
| R4 | → er, ↓ v, ← x | → x, ↓ er, ← **w** |

V2 audits clean: every token has at least one collision-free gesture.

**Residual, worth knowing.** R3 is the weakest zone in either layout: it sits diagonally
and has chords defined in *both* arc directions, so all four of its flicks are somewhat
tangential (0.66–0.75). They resolve correctly at realistic flick distances and are
covered by tests, but R3 is where mis-recognition will show up first if you tune the
thresholds.

**Tuning recommendation.** When you edit a layout, run the audit. The rule it encodes is
the one to design against: *put letters on radial flicks; save tangential flicks for
duplicates and macros.*

## 2. Chord-before-flick ordering swallows ordinary flicks

§5.2's `OnTouchUp` tests `_chordPath.Count >= 2` before it tests displacement. Because
zones are angular sectors, an ordinary flick clips the neighbouring sector on its way out
— an upward flick from L1 passes through L2 — so the chord branch claims it and `"an"`
appears where `u` was intended.

Evaluation order cannot fix this; the two gestures have to be told apart by the *shape* of
the motion. `#tryChord` requires all three of:

- **Landing** — the stroke finishes *on the arc*, inside the zone it claims to have
  reached. A cardinal flick usually exits the annulus or the arc's sweep entirely.
- **Travel** — at least `chord_angular_frac` (0.8) of a zone width of angular travel. The
  sharpest of the three: a real sweep between two zone centres covers a full zone width
  (22.5°), while a flick that merely grazes the next sector reaches only 13–14°. A chord
  has to *arrive* at the next key, not brush past it.
- **Drift** — radial movement within `chord_radial_drift_frac` (0.3) of the band. A thumb
  travelling along the arc holds a near-constant radius; a long flick crosses the band and
  is caught here even when it accumulates enough angular travel.

If those pass but no chord is defined for the path, the stroke falls through to the flick
branch rather than dying. That fall-through is load-bearing: on the right arc "flick left"
and "sweep to the next zone" are the same motion, so a strict reject would make backspace
unreachable even in V2.

**Consequence to be aware of:** where a flick is tangential, flick and chord differ only
in magnitude — a short stroke is the flick, a full sweep onto the next key is the chord.
V2 keeps that ambiguity away from letters, but it is inherent to the geometry.

## 3. Two branches of the state machine emit nothing

- **Tap** (§4.1) requires `Δt < 150ms`. A deliberate, slower press therefore falls out of
  every branch and returns `InputEvent.None()` — a dead keystroke, and a bad one, because
  slow presses are exactly what a new user makes. Since a genuine long press is already
  intercepted at 350 ms by the symbol wheel, any remaining low-displacement release is
  unambiguously a tap. Classification is now gapless: chord, else flick, else tap.
- **Flick** (§4.1) requires `Δt < 220ms`. A slow drag off the arc has no other possible
  meaning, so time-gating it only manufactures failures. No time limit by default;
  `flick_timeout_ms: 220` restores the spec's behaviour.

## 4. Double-tap-for-shift makes double letters untypeable

§4.3 assigns `SHIFT_NEXT` to a double-tap on any zone. The rule claims the *start* of a
gesture, before the engine knows what the gesture is, which has two consequences:

- The second letter of any repeat becomes a modifier: **see**, **letter**, **all**,
  **too** all lose a character.
- Any stroke beginning on the zone you just tapped is swallowed — tap `a`, then sweep
  L1→L2 for `"an"`, and you get a shift instead.

Both were reproduced in the browser before the fix. Shift already has a dedicated,
unambiguous gesture (L1 flick-left), so `double_tap_shift` defaults to `false`. Set it to
`true` for the spec's literal behaviour.

Shift itself is a three-state cycle — off → shift-next → caps-lock → off — which
reconciles §3.1 labelling L1 flick-left `[Caps Lock]` with the JSON emitting `SHIFT`,
without spending a second gesture.

## 5. The `R3 → R1` chord is not reachable as written

§4.2 defines `R3 → R1` (T→H) → `"th"`, but R2 lies angularly between them, so a
continuous drag necessarily crosses it and the literal path is `R3>R2>R1`. Chord matching
therefore tries the exact path first, then — only for a stroke that swept monotonically
across the arc, never doubling back — the endpoints alone. A monotonic sweep from A to B
*is* the A-to-B chord.

## 6. The `"te"` / `"th"` terminal-flick disambiguator is dropped

§4.2 says `R3 → R4` outputs `"te"` or `"th"` "depending on terminal flick angle". This
cannot be implemented against angular sectors: the upward kick out of R4 swings the stroke
back across R4's boundary, so the path reads `R3>R4>R3` and the "terminal flick" is
indistinguishable from a zone re-entry. Measured, then removed rather than left as a
gesture that fires one time in three.

`R3 → R4` emits `"te"`. Nothing is lost: `"th"` is still reachable three other ways
(R3 flick-right, the `R3 → R1` chord, and t+h as taps).

## 7. Arc radii are specified twice, inconsistently

§2.1 gives `R_min ≈ 45mm (or 18% screen width)` and `R_max ≈ 95mm (or 38%)`. On any phone
those disagree by more than a factor of two — 45 mm is about a fifth of a handset's
*height*, which would push the inner boundary off the keyboard entirely. The percentage
form is used by default (`radius_mode: "fraction"`); the millimetre form is available via
`radius_mode: "mm"` where a trustworthy pixel density is known.

Radii are additionally clamped so an arc can never grow taller than its surface or overlap
its opposite twin — otherwise both arcs claim the middle of the screen.

Relatedly, §3.1 labels the zones "Outer to Inner", but the JSON separates them purely by
`angle_range`; there is only ever one annulus. The labels are treated as cosmetic and
zones are resolved by angle, per the JSON.

## 8. Additions the spec implies but does not define

- **Chords for every bigram in §1.4.** §1 promises TH, HE, IN, ER, AN, ON, ST; the JSON
  defined five. `he`, `er` and `on` were added (`R1→R4`, `R4→R3`, `L4→L2`).
- **Hit slop.** Distinct tolerances for acquiring a zone (`hit_slop_*`) and for staying in
  one mid-drag (`drag_slop_*`, deliberately generous). Without the latter a fast sweep
  drops out of the arc and the chord is lost.
- **Layer contents.** §4.3 calls for numbers and symbols on long press but does not lay
  them out. Implemented as a two-ring fan opening *away* from the thumb origin, so the
  palm never covers the choices, with a dead-zone hub that cancels.
- **Efficiency meter.** §1 claims fewer, larger targets and chorded bigrams;
  characters-per-gesture is the number that says whether a layout delivers. A short
  phrase ("the stars in the east") measures 1.24.

---

## Verified

- `npm test` — 62 unit tests over `geometry.js`, `layout.js`, `engine.js`: every gesture
  class, both layouts, the whole alphabet, and the failure modes above as regressions.
- `node tools/audit-collisions.mjs` — layout reachability; exits non-zero on an
  unreachable token.
- Driven live in Chrome: 49 end-to-end gesture checks against the wired app (all taps,
  flicks, chords, shift/caps, both symbol layers, wheel cancel, off-arc rejection), plus
  typing "the stars in the east" and confirming repeats like "see" survive.

## Android system keyboard

§7.4's `InputMethodService` binding is built — see [`android/`](android/). It hosts the
web app in a WebView and turns engine events into `InputConnection` calls, so the input
logic is the same code the test suite covers rather than a second implementation to keep
in step. Assets are staged into the APK from the repo root at build time.

Verified: manifest (`BIND_INPUT_METHOD`, `android.view.InputMethod`, `android.view.im`
metadata), v2 signature, asset bundling, and the whole gesture set driven through a
stubbed bridge at the real keyboard size (360×196 dp) — taps, flicks, chords, shift/caps,
both symbol layers, space/backspace/enter routing, and `resetForNewField`. At that size
each zone is a 37×61 dp target, larger than a QWERTY key on the same phone.

Not verified: anything requiring hardware. No device was attached, so WebView input
latency is unmeasured. That is the one thing likely to decide whether this needs a native
Kotlin port of `engine.js`.

## Not done

- **iOS.** No `UIInputViewController` binding; there is no Xcode here. The same split
  applies — `engine.js`, `layout.js` and `geometry.js` are DOM-free and portable, only
  `app.js` and `renderer.js` are platform code.
- **Real-thumb testing.** Every threshold is validated against synthesised strokes, not
  hands. The numbers most likely to need adjusting on contact with real thumbs are
  `chord_angular_frac`, `chord_radial_drift_frac` and `flick_threshold_px`.
