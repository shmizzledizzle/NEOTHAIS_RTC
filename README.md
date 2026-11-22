# NEOTHAIS_RTC

> **Implemented.** A working web prototype of this specification lives in this repo.
> `npm start`, then open the printed LAN address on your phone. `npm test` runs the
> gesture-engine suite. Building it surfaced five gestures that the layout below makes
> geometrically unreachable — including space and backspace — plus a handful of smaller
> conflicts; all of it is logged with reproductions in
> [`IMPLEMENTATION_NOTES.md`](IMPLEMENTATION_NOTES.md), and §8 below is the map of what
> runs where.
>
> Try it: **https://shmizzledizzle.github.io/NEOTHAIS_RTC/** · install it as an Android
> system keyboard: [`android/`](android/README.md)

## Input methods

Neothais carries more than one input method; [`methods/registry.json`](methods/registry.json) lists them.

| method | what it is | runs on |
| :--- | :--- | :--- |
| `rtc-en` | **NEOTHAIS RTC**, the English radial thumb-chord keyboard specified below | web, Android |
| `flick12-ja-pc` | **Flick-12**, Japanese for PC keyboards, modelled on the mobile 12-key flick board | Linux (Fcitx5), Windows (TSF) |

### Flick-12 in one minute

Press a **parent key** for the 12-key row, then an **arrow** for the flick direction:

| key | row | | arrow | vowel |
| :--- | :--- | --- | :--- | :--- |
| `a k s t n h m y r w` | あ か さ た な は ま や ら わ | | (none) | あ-column: `h` → は |
| `g z d b p` | が ざ だ ば ぱ | | ← | い: `h ←` → ひ |
| `x` | ぁ (small) | | ↑ | う: `h ↑` → ふ |
| `,` `.` `-` | 、。？！ / 。・「」 / ー | | → | え: `h →` → へ |
| `'` | ゛゜小 cycle: つ→っ→づ, は→ば→ぱ | | ↓ | お: `h ↓` → ほ |

- **Pending kana:** a kana stays pending until the next key, and arrows re-aim it: `h ↓ ↑` is ふ.
- **Live conversion:** the text turns into kanji as you type, using the bundled Mozc OSS dictionary.
- **Candidates:** Space opens them. ←/→ change segment, Shift+←/→ resize it, ↑/↓ change the candidate, 1–9 pick one.
- **Suggestions:** they appear in a popup that sits below the text, or above it near the bottom of the screen. Tab steps into them.
- **Learning:** what you pick is learned locally and never sent anywhere.

Code: the Rust core is [`native/crates/ja-core`](native/crates/ja-core). The shells are in
[`native/shells/fcitx5`](native/shells/fcitx5/README.md) and
[`native/shells/windows-tsf`](native/shells/windows-tsf/README.md).
`cd native && cargo test` runs its tests.
The layout is [`methods/flick12-ja-pc/keymap.json`](methods/flick12-ja-pc/keymap.json).

---

# NEOTHAIS RTC (Radial Thumb Chord)
## Next-Generation Ergonomic Mobile Keyboard Specification
**Document Version:** 1.0.0  
**Target System:** Android InputMethodService / iOS Keyboard Extension / Web Canvas Prototype  
**Audience:** Software Engineers, AI System Architects (Hadal Agent)  

---

## 1. Executive Summary & Vision

Traditional mobile keyboards inherit the layout of 19th-century mechanical typewriters (QWERTY), forcing 26 tiny targets onto a flat rectangular grid. On touchscreen devices, this results in high collision rates, significant thumb movement overhead, and reliance on aggressive auto-correct engines.

**NEOTHAIS RTC** (Radial Thumb Chord) completely re-imagines English text input for touchscreens by leveraging:
1. **Biomechanically Aligned Thumb-Arc Geometry:** Curved zones that mirror the natural sweep radius of human thumb joints (carpometacarpal joint rotation).
2. **High-Efficiency 8-Zone Dual Radial Engine:** Reduces 26 discrete buttons to 8 oversized primary touch targets (4 left, 4 right).
3. **Primary-Tap + Cardinal-Flick Gesture Input:** Tapping an arc segment types high-frequency characters; flicking outward in cardinal directions ($\uparrow, \rightarrow, \downarrow, \leftarrow$) or diagonals accesses low-frequency characters.
4. **Fluid Bigram Chording / Sliding:** High-frequency character pairs (*TH*, *HE*, *IN*, *ER*, *AN*, *ON*, *ST*) are executed as a single continuous drag motion across adjacent zones.
5. **Zero-Prediction Dependency:** Designed for absolute deterministic precision without predictive text, auto-correct, or cloud telemetry.

---

## 2. Biomechanical & Spatial Architecture

### 2.1 Anchor Points & Polar Coordinate System
The keyboard is divided into two distinct, semi-transparent radial arcs positioned at the bottom corners of the screen.

```
+-------------------------------------------------------------+
|                                                             |
|                   DISPLAY / TEXT CANVAS                     |
|                                                             |
|                                                             |
|   /=====\                                       /=====\     |
|  / A O   \                                     / T E   \    |
| |   I     |                                   |   S     |   |
|  \   N   /                                     \   H   /    |
|   \=====/                                       \=====/     |
| (Left Thumb)                                 (Right Thumb)  |
+-------------------------------------------------------------+
```

Each thumb arc is mathematically modeled using polar coordinates $(r, \theta)$ centered at the ergonomic thumb rest origins:
* **Left Origin ($\mathbf{O}_L$):** $(x_0^L, y_0^L) \approx (0.15 \cdot W_{\text{screen}}, 0.92 \cdot H_{\text{screen}})$
* **Right Origin ($\mathbf{O}_R$):** $(x_0^R, y_0^R) \approx (0.85 \cdot W_{\text{screen}}, 0.92 \cdot H_{\text{screen}})$
* **Inner Radius ($R_{\text{min}}$):** $\approx 45\text{mm}$ (or $18\%$ screen width)
* **Outer Radius ($R_{\text{max}}$):** $\approx 95\text{mm}$ (or $38\%$ screen width)
* **Sweep Angle ($\Theta$):** 
  * Left Thumb Arc: $\theta_L \in [15^\circ, 105^\circ]$
  * Right Thumb Arc: $\theta_R \in [75^\circ, 165^\circ]$

---

## 3. Letter Frequency & Key Mapping Matrix

Character placement is derived from English character frequency distribution (E-T-A-O-I-N-S-H account for $\approx 67\%$ of total character occurrences).

### 3.1 Zone Allocations (8 Primary Targets)

#### Left Thumb Arc (4 Zones: L1, L2, L3, L4 - Outer to Inner)
| Zone ID | Tap (Center) | Flick Up ($\uparrow$) | Flick Right ($\rightarrow$) | Flick Down ($\downarrow$) | Flick Left ($\leftarrow$) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1 (Top/Outer)** | **A** | U | Y | C | [Caps Lock] |
| **L2 (Mid-High)** | **O** | L | M | P | B |
| **L3 (Mid-Low)** | **I** | V | Q | J | Z |
| **L4 (Bottom/Inner)**| **N** | G | K | X | [Symbol Layer] |

#### Right Thumb Arc (4 Zones: R1, R2, R3, R4 - Inner to Outer)
| Zone ID | Tap (Center) | Flick Up ($\uparrow$) | Flick Left ($\leftarrow$) | Flick Down ($\downarrow$) | Flick Right ($\rightarrow$) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **R1 (Bottom/Inner)**| **H** | W | [Backspace] | [Space] | [Enter] |
| **R2 (Mid-Low)** | **S** | F | D | B | C |
| **R3 (Mid-High)** | **T** | R | [Space] | [Punctuation] | TH (Macro) |
| **R4 (Top/Outer)** | **E** | W | X | V | ER (Macro) |

*Note: Custom key maps can be overridden via `layout_config.json`.*

---

## 4. Gesture & Input Engine Dynamics

### 4.1 State Machine Architecture
Input detection operates on a microsecond touch sampling pipeline categorized into three gesture states:

1. **TAP Event:** `TouchDown` $\rightarrow$ `TouchUp` within threshold radius $r_{\text{tap}} < 12\text{px}$ and time $\Delta t < 150\text{ms}$. Emits primary zone character.
2. **FLICK Event:** `TouchDown` $\rightarrow$ Displacement vector $\vec{d} = (x_1 - x_0, y_1 - y_0)$ exceeding threshold $d_{\text{min}} > 20\text{px}$ in time $\Delta t < 220\text{ms}$. Angle $\phi = \text{atan2}(dy, dx)$ determines cardinal quadrant ($\uparrow, \rightarrow, \downarrow, \leftarrow$).
3. **CHORD / SLIDE Event:** Continuous drag trajectory across adjacent zone boundaries without lifting the thumb (`TouchDown` $\rightarrow$ `Zone_A` $\rightarrow$ `Zone_B` $\rightarrow$ `TouchUp`).

### 4.2 Bigram Chording Rule Engine
When a continuous path is detected between zones within $\Delta t < 280\text{ms}$:
* **L4 $\rightarrow$ L3 (N $\rightarrow$ I):** Outputs `"in"`
* **L1 $\rightarrow$ L2 (A $\rightarrow$ O):** Outputs `"an"`
* **R3 $\rightarrow$ R4 (T $\rightarrow$ E):** Outputs `"te"` or `"th"` (depending on terminal flick angle)
* **R2 $\rightarrow$ R3 (S $\rightarrow$ T):** Outputs `"st"`
* **R3 $\rightarrow$ R1 (T $\rightarrow$ H):** Outputs `"th"`

### 4.3 System Micro-Gestures
* **Instant Backspace:** Quick inward swipe on any Right Thumb zone ($\leftarrow$).
* **Spacebar:** Quick downward swipe ($\downarrow$) on R1 or R3, or tap on mid-screen floating space pill.
* **Capitalization Shift:** Quick upward swipe ($\uparrow$) on L1 or double-tap any zone for `SHIFT_NEXT`.
* **Symbol Overlay:** Long press ($\Delta t > 350\text{ms}$) on any zone triggers a radial pop-out wheel containing numbers `0-9` and special characters (`!`, `@`, `#`, `$`, `%`, `?`, `&`).

---

## 5. Software Data Structures & Implementation (C# / Kotlin Specs)

### 5.1 JSON Layout Configuration (`neothais_layout.json`)
```json
{
  "layout_name": "NEOTHAIS_RTC_EN_V1",
  "version": "1.0.0",
  "arc_settings": {
    "left_origin_normalized": [0.15, 0.92],
    "right_origin_normalized": [0.85, 0.92],
    "inner_radius_mm": 45.0,
    "outer_radius_mm": 95.0,
    "flick_threshold_px": 24.0,
    "tap_timeout_ms": 150
  },
  "left_arc_zones": [
    {
      "zone_id": "L1",
      "angle_range": [15, 37.5],
      "tap_char": "a",
      "flicks": { "up": "u", "right": "y", "down": "c", "left": "SHIFT" }
    },
    {
      "zone_id": "L2",
      "angle_range": [37.5, 60.0],
      "tap_char": "o",
      "flicks": { "up": "l", "right": "m", "down": "p", "left": "b" }
    },
    {
      "zone_id": "L3",
      "angle_range": [60.0, 82.5],
      "tap_char": "i",
      "flicks": { "up": "v", "right": "q", "down": "j", "left": "z" }
    },
    {
      "zone_id": "L4",
      "angle_range": [82.5, 105.0],
      "tap_char": "n",
      "flicks": { "up": "g", "right": "k", "down": "x", "left": "NUM_LAYER" }
    }
  ],
  "right_arc_zones": [
    {
      "zone_id": "R1",
      "angle_range": [75.0, 97.5],
      "tap_char": "h",
      "flicks": { "up": "w", "right": "ENTER", "down": "SPACE", "left": "BACKSPACE" }
    },
    {
      "zone_id": "R2",
      "angle_range": [97.5, 120.0],
      "tap_char": "s",
      "flicks": { "up": "f", "right": "c", "down": "b", "left": "d" }
    },
    {
      "zone_id": "R3",
      "angle_range": [120.0, 142.5],
      "tap_char": "t",
      "flicks": { "up": "r", "right": "th", "down": "PUNCT", "left": "SPACE" }
    },
    {
      "zone_id": "R4",
      "angle_range": [142.5, 165.0],
      "tap_char": "e",
      "flicks": { "up": "w", "right": "er", "down": "v", "left": "x" }
    }
  ],
  "chords": [
    { "sequence": ["R3", "R4"], "output": "te" },
    { "sequence": ["R3", "R1"], "output": "th" },
    { "sequence": ["L4", "L3"], "output": "in" },
    { "sequence": ["L1", "L2"], "output": "an" },
    { "sequence": ["R2", "R3"], "output": "st" }
  ]
}
```

### 5.2 Core Touch Handler State Machine (C# Algorithm)
```csharp
public class RTCInputProcessor
{
    private const float FlickThresholdPx = 24.0f;
    private Vector2 _touchStartPos;
    private long _touchStartTimeMs;
    private ArcZone _activeZone;
    private readonly List<ArcZone> _chordPath = new List<ArcZone>();

    public InputEvent OnTouchDown(float x, float y, long timestamp)
    {
        _touchStartPos = new Vector2(x, y);
        _touchStartTimeMs = timestamp;
        _activeZone = ResolveZoneFromCoordinates(x, y);
        _chordPath.Clear();
        
        if (_activeZone != null)
        {
            _chordPath.Add(_activeZone);
            TriggerHapticFeedback(HapticType.LightImpact);
        }
        return InputEvent.None();
    }

    public InputEvent OnTouchMove(float x, float y, long timestamp)
    {
        ArcZone currentZone = ResolveZoneFromCoordinates(x, y);
        if (currentZone != null && (_chordPath.Count == 0 || _chordPath[_chordPath.Count - 1] != currentZone))
        {
            _chordPath.Add(currentZone);
            TriggerHapticFeedback(HapticType.SelectionChange);
        }
        return InputEvent.None();
    }

    public InputEvent OnTouchUp(float x, float y, long timestamp)
    {
        long duration = timestamp - _touchStartTimeMs;
        Vector2 delta = new Vector2(x, y) - _touchStartPos;

        // 1. Evaluate Multi-Zone Chord
        if (_chordPath.Count >= 2)
        {
            string chordResult = LookupChordSequence(_chordPath);
            if (!string.IsNullOrEmpty(chordResult))
            {
                return InputEvent.CommitText(chordResult);
            }
        }

        // 2. Evaluate Directional Flick
        if (delta.Length() > FlickThresholdPx)
        {
            FlickDirection dir = CalculateCardinalDirection(delta);
            string flickChar = _activeZone?.GetFlickMapping(dir);
            if (!string.IsNullOrEmpty(flickChar))
            {
                return ExecuteCommandOrCommit(flickChar);
            }
        }

        // 3. Evaluate Tap
        if (duration < 150 && _activeZone != null)
        {
            return InputEvent.CommitText(_activeZone.TapChar);
        }

        return InputEvent.None();
    }

    private FlickDirection CalculateCardinalDirection(Vector2 delta)
    {
        float angle = MathF.Atan2(delta.Y, delta.X) * (180.0f / MathF.PI);
        if (angle >= -45 && angle < 45) return FlickDirection.Right;
        if (angle >= 45 && angle < 135) return FlickDirection.Down;
        if (angle >= -135 && angle < -45) return FlickDirection.Up;
        return FlickDirection.Left;
    }
}
```

---

## 6. UI/UX Rendering & Visual Guidelines

1. **Frosted Glass / Radial Arc Styling:**
   * Render background arc shapes using frosted translucent glass styling (`backdrop-filter: blur(12px)`, `rgba(255, 255, 255, 0.15)` dark mode or `rgba(0, 0, 0, 0.08)` light mode).
   * Thin accent borders (`1px solid rgba(255, 255, 255, 0.25)`).
2. **Dynamic Kinetic Feedback:**
   * Active zone expands scale by $5\%$ during `TouchDown`.
   * Swipe vector indicator renders an illuminated gradient line along the thumb stroke trajectory.
3. **Haptic Engine:**
   * Distinct micro-haptic clicks for zone crossing, flick release, and chord completion.

---

## 7. Action Items for Hadal

To implement NEOTHAIS RTC in your environment:
1. **Parser & Config Loader:** Parse `neothais_layout.json` into internal zone models.
2. **Touch Coordinate Translator:** Map screen pixel coordinates $(x, y)$ into polar angles $(\theta)$ and radial distance $(r)$ relative to thumb origins $O_L$ and $O_R$.
3. **Gesture Engine:** Integrate the `RTCInputProcessor` state machine for handling Taps, Flicks, and Multi-zone Chord drags.
4. **Target Platform Binding:** Render canvas or native keyboard view (e.g., Android `InputMethodService`, iOS `UIInputViewController`, or web demo utilizing HTML5 Canvas / SVG).

---

## 8. Implementation Status

Web prototype (spec §7.4), zero dependencies, ES modules.

```
npm start     # static server; prints a LAN URL to open on a phone
npm test      # 127 unit tests: geometry, layout validation, gesture engine, suggestions
node tools/audit-collisions.mjs neothais_layout.json neothais_layout_v2.json --strict
              # flick/chord collision audit; --strict fails on any shadowed placement
```

| file | role | spec |
| :--- | :--- | :--- |
| `neothais_layout.json` | §5.1 layout, verbatim | §3, §5.1 |
| `neothais_layout_v2.json` | collision-free remap, **shipped default** | see notes §1 |
| `src/layout.js` | config parser, validator, alphabet audit | §7.1 |
| `src/geometry.js` | polar transform, zone resolution, wheel geometry | §2.1, §7.2 |
| `src/engine.js` | tap / flick / chord state machine, DOM-free | §4, §5.2, §7.3 |
| `src/renderer.js` | frosted arcs, glyphs, kinetic feedback, symbol wheel | §6 |
| `src/predict.js` | word suggestions — offered, never applied automatically | departs from §1.5 |
| `src/panels.js` | emoji and symbol pickers, settings overlay | — |
| `data/words-en.json` | bundled 5,000-word frequency list | — |
| `data/emoji-en.json` | bundled 828 emoji in 11 categories | — |
| `data/symbols-en.json` | bundled 307 symbols in 8 categories | — |
| `src/app.js` | pointer binding — the only platform-specific module | §7.4 |
| `tools/audit-collisions.mjs` | flick/chord collision analysis | — |
| `android/` | Android `InputMethodService` — the system keyboard | §7.4 |

Live demo: **https://shmizzledizzle.github.io/NEOTHAIS_RTC/** — open it on a phone.

`layout.js`, `geometry.js` and `engine.js` have no DOM dependency, so a native port
replaces `app.js` and `renderer.js` and keeps the input logic as-is. The Android keyboard
in [`android/`](android/README.md) takes the shortcut of hosting the web app in a WebView,
which reuses the tested engine verbatim; see that README for how to build and install it.
No iOS binding yet.

**Deviations from the text above** are individually justified in
[`IMPLEMENTATION_NOTES.md`](IMPLEMENTATION_NOTES.md): the chord/flick classifier is
decided by motion shape rather than §5.2's evaluation order, two of §4.1's timing gates
are removed because they emit nothing, §4.2's terminal-flick `"te"`/`"th"` split is
dropped as unimplementable, and §4.3's double-tap-for-shift is off by default because it
makes double letters untypeable.

---
*NEOTHAIS RTC Specification Sheet — Optimized for High-Velocity, Zero-Autocorrect Ergonomic Mobile Input.*
