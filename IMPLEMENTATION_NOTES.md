# NEOTHAIS RTC — implementation notes

Everything the working prototype does differently from `README.md`, and why. The README is
treated as the specification; this file is the engineering log against it.

Each item is reproducible: the unit suite (`npm test`, 127 tests) encodes the resolved
behaviour, and `node tools/audit-collisions.mjs --strict` re-derives the layout findings
from geometry rather than from opinion.

The later entries came from a phone, not from a test, and the pattern is worth naming: the
gesture engine has held up, while every real failure has been in the host around it —
platform APIs, view sizing, z-order, and a layout audit whose warnings I was filtering
out.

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

- `npm test` — 127 unit tests over `geometry.js`, `layout.js`, `engine.js`, `predict.js`:
  every gesture class, both layouts, the whole alphabet, held repeat and its acceleration,
  the rolling-thumb rule, and the failure modes above as regressions.
- `node tools/audit-collisions.mjs` — layout reachability; exits non-zero on an
  unreachable token.
- Driven live in Chrome: 49 end-to-end gesture checks against the wired app (all taps,
  flicks, chords, shift/caps, both symbol layers, wheel cancel, off-arc rejection), plus
  typing "the stars in the east" and confirming repeats like "see" survive.

## 9. A tap on a phone is not a tap on a mouse

First real-thumb session, from the on-screen counters: **33 characters, 69 gestures, 33
backspaces.** Half the input was correction.

The cause is that a thumb pivots as it presses. A deliberate tap routinely drifts 25–35px
on a phone, and the spec's flick threshold is 24px (§4.1), so ordinary taps were clearing it
and being delivered as flicks — the keyboard typed a different letter from the one pressed,
and every second gesture was a fix. On a desktop mouse, taps land on one pixel, which is why
none of the automated work caught it.

A flick is now separated from a rolling thumb by being either decisively long or fast:

| setting | default | meaning |
| :--- | :--- | :--- |
| `flick_threshold_px` | 30 | below this it is always a tap |
| `flick_certain_px` | 55 | above this it is always a flick, at any speed |
| `flick_min_velocity` | 0.22 px/ms | between the two, speed decides |

The spec's `Δt < 220ms` gate was reaching for this same idea, but duration alone also
rejects slow deliberate flicks; speed is the property that actually differs between the two
gestures. Anything failing the test falls through to the tap rather than being dropped.

The turn-it-off switch is `flick_min_velocity: 0`.

**Consequence:** a slow, short drag now types the letter it started on. To flick slowly you
have to go past `flick_certain_px`. `Log` in the demo controls prints how each stroke was
read — zone, tap or flick, distance, duration, speed — which is the panel to check when the
wrong character appears.

## 10. Suggestions, without autocorrect

Added at the user's request; it is a deliberate departure from §1.5's "Zero-Prediction
Dependency", and the line is drawn so the determinism claim still holds where it matters:

- **Nothing is ever substituted.** A suggestion becomes text only when it is tapped. Space,
  enter and punctuation never accept one, so what you typed is what you get.
- **No guessing at intent.** These are prefix completions of the letters actually committed,
  ranked by word frequency. A typo yields *no* suggestion rather than a confident wrong
  word — `iii` offers nothing.
- **Nothing leaves the device.** The 5,000-word frequency list is bundled; the Android build
  holds no `INTERNET` permission at all.

Accepted words are remembered and ranked up, but frequency still dominates: three
acceptances of "thermodynamics" will not displace "that" under the prefix `th`.

The keyboard cannot read the field it types into — an `InputConnection` round trip from the
WebView bridge would have to block the UI thread — so the prefix is accumulated from what
the engine commits, and reset by any non-letter or a change of field.

## 11. Legibility: the arcs are already as big as they can get

Hints were a fixed 9px and dim, which is unreadable on a phone. Both type sizes now derive
from the arc band, so proportions hold at any surface size, with a user scale slider on top.

Scaling type alone runs out quickly, though: a zone is roughly 43×70px, and the arcs cannot
grow to make room — they are already capped so the two of them do not overlap in the middle
of the screen. A legible primary glyph and four legible hints do not both fit.

So the answer is decluttering rather than shrinking. `Hints: Active only` shows the four
options for the zone under the thumb, at full size, with the primary letter dimmed away —
which is also the right mode once the eight primaries are learned.

## 12. Held backspace

Flick up on H and keep holding: it deletes once immediately, then repeats on an interval
that accelerates from 62ms to a 26ms floor.

Repeat is the one gesture resolved *before* touch-up, which is what makes it possible at
all, so it is fenced in: only commands named in `repeatable_commands` repeat, and only when
the flick direction is **radial** at that zone. Radial means the stroke cannot also be a
sweep along the arc, so firing early can never steal a gesture from the chord classifier.
H's leftward flick is also backspace but points straight along the arc into S, so it stays a
release-time gesture and does not repeat.

## 13. A hint that cannot fire is worse than no hint

Reported from the phone: "trying to type x rides over into z and is untypable."

`L4` flick-right carried `x`. That direction is 100% tangential at L4 — it *is* the `L4→L3`
sweep — so the stroke resolved as the `"in"` chord while the hint said `x`. The collision
audit had flagged it all along, as `shadowed`, and I had allowed it because `x` was still
reachable from `R4`. That was the wrong call: a hint is a promise, and this one could not be
kept.

V2 now leaves every shadowed slot **null** rather than filling it with a duplicate — seven
of them. Each affected token keeps its collision-free home, so nothing became unreachable:

| cleared | token still reached by |
| :--- | :--- |
| `L1` ↑ | `c` — `R2` flick-right |
| `L4` → | `x` — `R4` flick-right |
| `R1` ← | backspace — `R1` flick-up |
| `R2` ← | `b` — `L2` flick-left |
| `R3` ← | space — `R1` flick-down |
| `R3` → | `th` — the `R3→R1` chord |
| `R4` ↑ | `w` — `R4` flick-left |

`node tools/audit-collisions.mjs --strict` now fails on *any* shadowed placement, and a test
holds V2 to that bar. The audit had been telling me this for days; I had it filtering for
`unreachable` and treating `shadowed` as acceptable.

## 14. Hints were being drawn outside their own zones

The same report had a visual half: `x` and `z` were overlapping and neither was legible.

Hints sit at a cardinal offset from the zone's centre, and that offset was one number for
all four directions. But a zone is a curved wedge — thin across the arc band (65px) and
thinner along it (40px) — so left/right hints were being pushed past the sector edge and
landed among the neighbouring zone's hints.

`hintSpread` now finds the sector edge in each direction by bisection and sits inside it.
Not an estimate: an ellipse approximation of "available room" overshot through the curved
edge, the radial edges, and the ends of the sweep. Spreads come out between 13px and 26px
depending on direction, and a test asserts every hint resolves to the zone it describes.

Placement lives in `geometry.js`, not the renderer, so it can be checked without a browser.

## 15. The symbol fan and the suggestion strip fought over the same touches

The fan opens over the region the suggestion strip occupies, and the strip was `z-index: 5`
against the fan's `3` — so chips sat on top of the digits and swallowed taps meant for them.
The fan is now above the strip, and the strip hides entirely while the fan is open. A modal
choice should own every touch in its area.

## 16. Arc height and anchor are one setting, not two

Asked to sit the arcs higher, the anchors moved from `0.92` to `0.86` of the surface height.
That worked, and immediately broke the suggestion strip: the arcs rose to 34px from the top
of a 196dp keyboard, and the strip needs about 34px on its own.

The two have to be chosen together. The arcs are capped by *width* (so the pair cannot
overlap), which means extra height never enlarges them — but it does lift them off the
bottom edge, which is exactly what a thumb wants. At 220dp on a 384dp-wide screen the arcs
keep their full 134px radius, clear the bottom by 31dp, and leave 49dp for suggestions. A
test asserts all three, including that height is *not* what limits the radius — because when
it is, the targets have silently shrunk and that is precisely how this went wrong before.

## 17. The audit was too blunt, and it cost a working gesture

Reported next: continuous backspace was missing. It was implemented — but the gesture people
reach for is an *inward* swipe on H, per §4.3, and that slot had been emptied one round
earlier as "shadowed".

The audit was measuring the wrong thing. It asked "is there any chord leaving this zone in
this arc direction?", and there is: `R1 → R4` (`"he"`). But R4 is three zones away. A short
flick only ever grazes the *next* sector, so it can only be confused with a chord that ends
there. A chord to a distant zone needs a long, deliberate sweep and is in no danger.

Restricting the check to immediately-adjacent chords restores `R1` flick-left (backspace) and
`R3` flick-right (`"th"`) — both of which had passing tests before I cleared them — while
keeping the five genuine conflicts empty. V1's unreachable list correctly shrinks from four
tokens to three.

Two rounds in a row, the layout came out wrong because I trusted a coarse reading of my own
tool: first by ignoring `shadowed`, then by over-applying it.

## 18. Auto-repeat keyed on the wrong property

Repeat originally armed only on flicks that are *radial* at their zone, reasoning that only
those cannot be confused with a chord sweep. But backspace's natural gesture runs straight
along the arc, so the one gesture anybody would try was precisely the one that could not
repeat.

The property that actually separates a hold from a sweep is **stillness**: displacement past
the flick threshold, and the thumb parked for `repeat_delay_ms`. A sweep is continuously
moving and can never satisfy it. Direction stops mattering, and repeat works on any
repeatable command wherever it is mapped.

The trade, now tested both ways: pausing midway through a genuine chord sweep for a third of
a second resolves as the repeat rather than the chord. Sweeps do not normally pause.

## 19. Emoji and settings are panels, not gestures

Both were added by request, and both deliberately avoid the arcs.

There is no spare gesture to spend. All 32 flick slots are accounted for, the tangential ones
are unusable, and long-press already belongs to the symbol layer. More to the point, neither
task wants a gesture: emoji is browse-and-pick, and settings are set once. They get buttons
in the dead space between the two arcs, where no thumb sweep can reach them.

- **Emoji**: 828 curated emoji in 11 categories, bundled, with a recently-used row that
  builds itself from what you pick. Restricted to single codepoints and a handful of
  well-known sequences — exotic ZWJ combinations render as tofu or as two unrelated glyphs
  depending on the Android version.
- **Settings**: letter size, hint mode, suggestions, haptics, frosted glass, reduced motion,
  layout, gesture log, and — only when the host can apply it — keyboard height. It replaces
  the browser demo's control strip entirely, because as a system keyboard there was no way to
  reach any of those.

Keyboard height belongs in there as an accessibility control, not a cosmetic one: the arcs
are anchored near the bottom and capped by width, so height is the only lever that lifts them
further off the bottom edge.

The panels are pure DOM, which left them the one uncovered part of the keyboard. They are now
tested against a small DOM stub in the same suite — cheaper than a browser, and it catches the
empty-picker class of failure that a screenshot would have to be lucky to show.

## 20. Two constructors for one record

`Uncaught TypeError: Cannot read properties of undefined (reading 'x')` on the first drag
across the punctuation or number wheel.

A live touch is described by one object, and it was being built in two places: a full record
for a press that lands on a zone, and a shorter one for a press that lands on an
already-open symbol wheel. When held-repeat added `movedFrom` to track where the thumb last
moved, only the first got it. `onTouchMove` reads `movedFrom.x` on every sample, so opening
a symbol layer and moving a finger threw immediately — a whole layer of the keyboard, dead.

Both paths now go through one factory, so the shape cannot diverge again, and a test asserts
the two records carry identical fields. Reintroducing the old short record makes four tests
fail, which is the only evidence that a regression test is worth anything.

Worth noting where this came from: the wheel path was written before repeat existed, and
adding a field to a struct is exactly the change that looks local and is not. A single
constructor would have made it local.

## 21. Speed was never the right discriminator

Reported: "swiping directly left on O to get b still gives o."

The hint was not misplaced — the classifier was wrong. Tabulating the decision showed a
**40px leftward swipe reading as a tap at any speed slower than 200ms**. To get `b` you had
to cover 40px in under 180ms, which is a flick-flick, not a swipe.

The reasoning behind that gate was backwards. It was introduced to stop a rolling thumb
during a tap being read as a flick, on the assumption that a roll is slow and a flick is
fast. The opposite is true: **a tap is quick**, so a thumb rolling 30px during one moves at
0.25px/ms — faster than a deliberate 50px swipe taken at leisure. Velocity does not separate
the two at all.

Distance does. A roll is 25–30px; a swipe is 40px and up. So the threshold does the work, the
velocity term is a weak tie-breaker in the narrow band just above it, and where the line sits
is a genuine trade rather than a fact:

| preset | threshold | decisive | min speed |
| :--- | :--- | :--- | :--- |
| Easy · swipes win | 26px | 30px | — |
| **Balanced** (default) | 32px | 44px | 0.08px/ms |
| Precise · taps win | 38px | 50px | 0.15px/ms |

It is a setting in the panel, because which end of that trade suits a hand is not something
to guess at. The tests now assert the contract from both directions: a 28px roll stays a tap
at 90ms, 200ms and 400ms, and a 42px swipe is a flick at all three.

Second time in this file the fix was "the layout JSON pinned the old value and overrode the
new default". Both layouts spell the tuning out, and it has to be edited in both places.

## 22. A gutter between the wedges, and where hints can actually go

Also reported: the arcs are so sharp that the primary letters sit flush against each other,
leaving nowhere to arrange each zone's flick letters around it.

Zones tile the arc exactly, which is right for hit testing and wrong for reading. There is
now a 2.6° gutter and a 2px radial inset in the *drawn* wedge, with rounded joins.
**Hit testing still covers the full sector**, so the separation costs no accuracy — a test
asserts both halves of that.

The harder half is the hints. Measuring the room inside one 20°×61px wedge:

```
zone  drawn width   up     right  down   left
L2    19.9deg       22.3   18.5   14.9   13.6      (px from the centre)
L4    19.9deg       20.3   11.7   20.3   11.9
primary glyph 24.8px, hint 14.4px
```

Sideways there are 12px to play with, against a 25px primary letter. Four legible hints
around a legible primary **do not fit**, and no tuning changes that — the arcs are already
capped at their maximum radius so the pair cannot overlap.

So the ring the request describes is only possible when one zone's hints have the surface to
themselves. `Active zone only` is now the default: it frees the hints from the wedge boundary
and places all four at an even 26px in true screen-cardinal directions, so a hint's position
*is* its gesture. `All at once` stays available for learning the map and shrinks the primary
to 0.29 of the band to make room; a test holds each mode to its own clearance.

## 23. The symbol layers were never complete

Reported: `=` is missing. It was, and so was most of its class — the two radial layers carry
`! @ # $ % & ? *` and `' " - _ / : ; +` and nothing else, which leaves out `= < > [ ] { } \ |
~ ^ \`` and every currency sign but the dollar.

That is not something the arcs can absorb. Sixteen wheel slots are all there is, and the
gesture budget is already spent — so symbols get a picker, third button in the chrome, sharing
the machinery the emoji grid already uses: 307 characters across Math, Code, Brackets,
Currency, Punctuation, Marks, Arrows and Greek, with the same recently-used row.

`EmojiPanel` became `PickerPanel` in the process. It was never emoji-specific — tabs, a
scrolling grid, and a recents category built from what gets picked — and having two copies of
that would have been the same mistake as the two touch records in note 20.

`=` also went onto the punctuation wheel, next to `+`. It is common enough in ordinary writing
that reaching for a panel every time would be its own annoyance, and a wheel ring resizes to
whatever it is given.

## 24. Committing on pointerdown inside a scroller

Reported: scrolling the emoji or symbol picker types whatever the thumb passes over.

Two mistakes, both mine, in the same three lines. The cells committed on `pointerdown`, so a
touch that was the beginning of a scroll counted as a choice. And they called
`preventDefault()` on it, which tells the browser not to start the scroll at all — so the
grid was fighting to scroll *and* typing while it did.

Both are fixed by getting out of the way: cells listen for `click`. The browser already
decides whether a touch became a tap or a drag, and suppresses the click when it dragged —
that is exactly the judgement needed, and it is not ours to make. `touch-action: manipulation`
on the cell removes the historical tap delay that made `pointerdown` tempting in the first
place. The scrolling containers declare `pan-y` / `pan-x` so only their cells opt out.

A test asserts a cell listens for `click` and *not* `pointerdown`, because this is an easy
thing to reintroduce while chasing responsiveness.

Both pickers also gained a backspace in their bar — deleting a mis-picked emoji should not
require closing the panel — with hold-to-repeat, placed in the bar precisely because it must
be nowhere near what is being scrolled.

## 25. A timer that outlived its button

Adding that backspace repeat hung the test suite: 127 tests passing, process never exiting.

The repeat was armed on `pointerdown` and cleared on `pointerup`, which covers the finger but
not the panel. Closing mid-hold, or rebuilding the grid on a category switch, threw the
button away and left the interval running — so the keyboard would have carried on deleting
with nothing on screen to explain it. `close()` and `#build()` now cancel it, and the panel
keeps a handle so they can.

Worth recording how it surfaced: a leaked timer is invisible in a browser and obvious in
`node --test`, which cannot exit while one is pending. The DOM stub earned its place twice
over.

And a process note. Four of the edits in this round silently did not apply — I was patching
by string replacement without checking the strings matched, so a "fix" and its test both
vanished while the suite reported green. Every replacement in this repo now asserts its own
match and fails loudly.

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

Verified on hardware (Samsung SM-S948U, Android 16 / SDK 36): installs, registers as an
IME, setup screen runs, no crashes.

The first hardware run did crash, and the cause is worth recording:
`Settings.Secure.ENABLED_INPUT_METHODS` is unreadable to apps targeting SDK 34+ and throws
`SecurityException` instead of returning null, so the setup screen died in `onResume`. It
now asks `InputMethodManager` instead. There is no supported way to read which IME is
currently *selected*, so the keyboard stamps its own last-use time into
`SharedPreferences` for the setup screen to read.

Two further faults showed up only on the device, both invisible to the build:

- **The keyboard never appeared.** `onEvaluateInputViewShown()` returns false by default
  whenever the framework believes a hard keyboard is attached, which it did with the phone
  tethered for development. Forced true.
- **Then it appeared at two thirds size.** `InputMethodService.setInputView()` discards the
  LayoutParams of the view it is handed and re-adds it as `MATCH_PARENT x WRAP_CONTENT`, so
  the requested 196dp was dropped and the view collapsed to about 125dp. The arcs then hit
  their vertical-headroom clamp and shrank to a 107px radius with a 38px band, which is why
  the lettering came out cramped and overlapping. The height now comes from the children
  measuring that tall, with `setMinimumHeight` as a backstop; radius is back to 134px with a
  65px band, limited by arc separation as intended rather than by height.

Both were found by making the keyboard report its own state on screen, after the device
turned out to withhold the main logcat buffer. That overlay was itself over-eager at first —
WebView requests `/favicon.ico` unprompted, there is not one, and every sub-resource failure
was being treated as fatal, so a red error covered a working keyboard. Only main-frame
failures are fatal now.

Still unmeasured: WebView input latency with the keyboard actually selected. That is the
one thing likely to decide whether this needs a native Kotlin port of `engine.js`.

## Flick-12 (Japanese, PC keyboards)

Flick-12 is a second input method, not part of the RTC spec above. Its design is in the
README's "Input methods" section; this section records the decisions that weren't obvious.

**A kana stays pending, and arrows re-aim it.** The parent key alone types the あ-column,
which matches a 12-key tap. The kana then stays open until the next key, so a wrong arrow
is fixed by pressing the right one. Re-aiming drops any ゛゜小 already applied. `'`
works on the last kana even after it is locked in, because on the phone the ゛゜小 key
comes *after* the kana.

**Live conversion leaves the pending kana alone.** Converting the kana being aimed made
the preedit flicker between readings with every arrow press (は→箸→ひ→…). Only the
locked-in part is converted; the pending kana is shown as plain kana, in bold.

**Two cost tweaks Mozc's data needs.** A plain Viterbi search over the Mozc OSS
dictionary converts はし to は|し, because particles cost almost nothing. Mozc's segmenter
forbids a phrase that starts with a function word, and a 5000-cost penalty on a
sentence-initial particle does the same job. Separately, every end-of-sentence cost in
Mozc's matrix is 0, so stems like 走っ ranked as predictions. Inflected forms other than
the dictionary form now cost 3000 more in predictions. With both changes, conversion
matches Mozc's `evaluation.tsv` exactly on 82.1% of sentences.

**The dictionary is committed, in its own format.** Compiled naively it was 64 MB. Three
changes brought it to 37 MB, which git packs to about 18 MB (format at the top of
`ja-core/src/dict.rs`):
- the connection matrix keeps only each row's most common value plus exceptions, because
  88% of each row is that one value;
- readings are encoded at one byte per kana instead of three;
- strings are NUL-terminated instead of carrying length fields.

Nothing is parsed at load time, so the Windows shell can memory-map the file and share it
across processes.

**TSF wants an answer before it delivers a key.** `OnTestKeyDown` must say whether a key
will be eaten, and a key it declines never reaches `OnKeyDown`. That is why
`Engine::would_consume` exists. A randomized test checks it against `key()` over 300 walks
of 25 keys. Keys the engine commits *and* passes on (an unmapped `0` while converting) are
claimed, and the shell types them itself after the commit.

**Learning is per segment as well as per word.** A choice that spans several dictionary
words (派し for はし) cannot be reached by lowering one word's cost. Learned segments go
into the lattice as nodes of their own.

Status:
- Linux/Fcitx5: built and used on the dev machine.
- Windows/TSF: type-checked from Linux only. The gaps are listed in its README.

## Not done

- **iOS.** No `UIInputViewController` binding; there is no Xcode here. The same split
  applies — `engine.js`, `layout.js` and `geometry.js` are DOM-free and portable, only
  `app.js` and `renderer.js` are platform code.
- **Real-thumb testing.** Every threshold is validated against synthesised strokes, not
  hands. The numbers most likely to need adjusting on contact with real thumbs are
  `chord_angular_frac`, `chord_radial_drift_frac` and `flick_threshold_px`.
