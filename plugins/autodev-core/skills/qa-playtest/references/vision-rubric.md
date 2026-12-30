# Vision Rubric for QA Playtest

Review the screenshots listed in `vision-pack.json`. Mechanical checks have already measured overflow, tap targets, dead clicks, timer ticks, overlay bounding-box overlaps, and single-letter wraps; each screenshot lists its `measuredFindings`. Do not repeat those.

Inspect each screenshot for the five Owner-Eyes visual defect classes that DOM rules cannot see:

| rule | Look for |
|---|---|
| `CANVAS-EDGE-CLIP` | Sprites, scenery, hero heads, badges, or props inside a `<canvas>` abruptly cut off against the top, bottom, or side viewport edge. |
| `AFFORDANCE-MISMATCH` | An interactive game element or CTA looks decorative (or a non-interactive label looks like a button), making the next action unclear. |
| `OVERLAY-CROWDING` | A toast, banner, floating chip, or nav bar visually collides with canvas landmarks, characters, or adjacent HUD pills even if DOM boxes barely miss. |
| `COPY-AND-WRAP` | Unnatural line breaks, orphan characters, truncated labels inside canvas text, or copy that contradicts the active mode. |
| `UNFINISHED-MVP` | Placeholder art, jagged/unaligned canvas layers, empty voids with no guidance, or jarring contrast drops. |

## Output Format

Return ONE JSON array and nothing else:

```json
[
  {
    "viewport": "390x844",
    "journey": "sandbox-mode",
    "rule": "CANVAS-EDGE-CLIP",
    "severity": "P1",
    "confidence": 0.85,
    "sel": "#scene",
    "observation": "Top canopy of the scenery sprite is clipped flush at y=0 of the canvas.",
    "screenshot": "390x844-sandbox-mode.png"
  }
]
```

- `confidence` is `0` to `1`. Omit anything below the rule's `minConfidence` (default `0.4`).
- Write one factual sentence per distinct visual defect. No praise, no speculation about source code.
- Vision findings are advisory until promoted into a mechanical detector or fixed and re-verified.
