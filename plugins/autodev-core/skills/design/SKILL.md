---
name: design
description: Creates distinctive UI with preserved structure. Avoids generic AI aesthetics. Use when designing or refining user interfaces.
when_to_use: "Invoked when the user says \"design\", \"ui\"."
allowed-tools: Read, Write, Edit, Glob, Grep, Bash, mcp__Claude_Browser__*
model: opus
user-invocable: true
---

# Frontend Design

Create distinctive, production-grade interfaces that avoid generic "AI slop" aesthetics.
This covers web components, pages, applications, marketing and landing pages, and any
frontend where visual quality matters.

Read the requested scope and the existing design system first, for every task. Routine
feature work preserves established tokens, structure and interaction patterns: go to
**Preserve UI Structure**. A new site, landing page or visual redesign goes through **Design
Thinking**, then the **Direction brief**.

Use the browser driver actually exposed by the current host and its documented schema.
Resolve it before promising live verification: historical tool names and opening a browser
window do not establish agent control.

Load a reference when its case applies:

| Reference | When to Load |
|-----------|--------------|
| `${CLAUDE_SKILL_DIR}/references/preserve-ui.md` | Changing existing UI: the full protocol, checklists and common traps |
| `${CLAUDE_SKILL_DIR}/references/web-interface-guidelines.md` | Forms, focus states, animation, a11y, dark mode, touch, i18n |
| `${CLAUDE_SKILL_DIR}/references/background-craft.md` | A hero or section led by a photographic or generated background: sourcing, reframing, video loops, legibility over an image |
| `${CLAUDE_SKILL_DIR}/references/layout-and-variants.md` | Choosing a responsive pattern, composing a component API, or generating several variants of a page |
| `${CLAUDE_SKILL_DIR}/references/claude-design-canvas.md` | Working on the Claude Design canvas: input channels, checkpoints, export, limitations |
| `${CLAUDE_SKILL_DIR}/references/claude-design-handoff.md` | Porting a Claude Design handoff bundle into a component tree |

## Design Thinking

For new visual exploration, choose a clear direction grounded in the user's task:

1. **Purpose**: What problem does this solve? Who uses it?
2. **Tone**: for example brutally minimal, maximalist chaos, retro-futuristic,
   organic/natural, luxury/refined, playful/toy-like, editorial/magazine, brutalist/raw, art
   deco/geometric, soft/pastel or industrial/utilitarian.
3. **Differentiation**: What makes this unforgettable?

Execute with precision. Bold maximalism (elaborate code, extensive animation, effects) and
refined minimalism (restraint, precision, spacing, typography, subtle details) both work: the key is
**intentionality, not intensity**. Commit fully to the vision and do not hold back.

## Direction brief (required before any code)

A new site, landing page or visual redesign starts with a written direction brief. No
markup, component or token is written until it exists. Routine feature work inside an
established product skips it and keeps that product's system. The brief names:

1. **Three references from `design-refs-kb`**, queried by the client's industry and by the
   tone chosen above. **At least two come from outside the client's industry.** For each,
   name the one thing taken from it. When `design-refs-kb` is not installed, say so in the
   brief and pick three award-level sites by hand under the same rule. Never fall back to a
   list of SaaS homepages.
2. **One signature moment**: the single interaction, layout or visual a visitor will
   remember, and the section it lives in.
3. **A type pairing off the overused list.** Inter, Geist, Roboto as a display face, Poppins
   and Montserrat are refused for display and body alike. Name the display and the text
   face, with their source and weights.
4. **A committed palette**: the ground, the ink, one dominant colour and one accent, as hex
   values with their roles. Not a purple-to-blue gradient on white, and not the safe cream
   background.

Then, for a site build:

- **Load the `motion-design` skill** and plan the signature moment and the page motion with
  it, before building.
- **Ship the options artifact first**: two or three real variants of the direction, with
  real content, so the owner picks before the build starts. **On an unattended run**
  (scheduled or dispatched, nobody can answer before it ends), build the variants the same
  way, then decide: ship the one you would recommend as its own revertible commit. Log the
  decision, each alternative and why it lost as a `DYn` row with the artifact link, keep
  the losing variants at a named commit, and open the run's report with a review item
  linking the options artifact. The owner reviews afterwards and can revert or swap.
- **Before publish**, run the `unslop` sweep, which includes the pinned `impeccable detect`
  probe for template tells.

## Preserve UI Structure

When modifying existing UI: **read before write, match don't invent, extend don't replace.**

1. Read the target, parent, siblings and layout before touching anything.
2. Match existing grid, spacing and component patterns exactly.
3. Use existing components. Never create "similar but different" ones.
4. Check all breakpoints match siblings.

Then load `${CLAUDE_SKILL_DIR}/references/preserve-ui.md` for the full protocol.

## Implementation

Write working code (React/Vue/HTML) that is production-grade, functional, visually striking,
memorable, cohesive with a clear aesthetic point of view and meticulously refined in every
detail.

**Responsive design is required: mobile (375px), tablet (768px) and desktop.** Adapt layouts
to the actual content, task and supported breakpoints. A responsive pattern is no mandate to
replace existing navigation.

Before creating any new component, on new or existing UI: check whether an existing one can
be extended, use the design tokens (CSS variables), and check `standards` for loading, empty
and error states.

- **Type**: preserve established type tokens when extending a product. For a new direction,
  choose legible type that supports hierarchy and loading/performance constraints. System
  fonts are valid when they serve it. Pair a display font with body type only when the
  content benefits.
- **Color**: commit to a cohesive palette in CSS variables. Dominant colors with sharp
  accents beat timid, evenly distributed palettes.
- **Motion**: CSS-only for HTML, the Motion library for React. Use it for micro-interactions
  and for high-impact moments: an orchestrated page load with staggered reveals, and scroll
  and hover states that surprise.
- **Composition**: unexpected layouts, asymmetry, overlap, diagonal flow, grid-breaking
  elements, and generous negative space OR controlled density.
- **Backgrounds & Visual Details**: create atmosphere and depth, not just solid colors: gradient meshes,
  noise, geometric patterns, layered transparencies, dramatic shadows, decorative borders,
  custom cursors, grain. A background you SOURCE or GENERATE has its own legibility, crop,
  weight and reduced-motion problems, and its hero shows no product UI at all. Load
  `background-craft.md` before building one.
- **Components**: avoid boolean prop proliferation. Create explicit variant components, and
  compound components with shared context for complex UI.

## AI Slop Detection Checklist

Use these signals as prompts to inspect fit with the actual task, not a score or restart
gate. Three shared patterns do not prove poor design. Preserve accessible, consistent
components unless observed evidence supports a change. Consistency across an existing
product is valuable. Make intentional choices for the context: novelty alone is not a
requirement or acceptance criterion.

| Signal | Fix |
|--------|-----|
| **Safe font**: Inter, Geist, Roboto as display, Poppins, Montserrat | Pick the pairing in the direction brief |
| **Purple gradient**: purple/blue on white | Choose a committed palette, not a safe default |
| **Card grid**: 3 identical cards in a row | Vary sizes, overlap, offset |
| **Centered everything**: all content symmetric | Asymmetry, left-aligned text, varied alignment |
| **No texture**: flat solid backgrounds | Grain, noise, mesh gradients or patterns |
| **No motion**: static page load | Staggered reveals, scroll-triggered animation |
| **Stock illustration style**: flat vector people, blobs | Photography, 3D renders or hand-drawn elements |
| **Predictable layout**: header, hero, 3 cards, CTA, footer | Break the flow with unexpected sections |
| **Same as last time**: a previous design's patterns reused | Deliberately choose a different direction |

## Design Quality Gate

Before shipping any new UI, check these against the existing design:

1. **Pattern match**: Read 2-3 existing pages/components. Does the new UI use the same spacing scale, border radius, shadow depth and color tokens?
2. **Font consistency**: Same font family and size scale as existing pages? No mixing fonts.
3. **Scroll check**: Does any text get trimmed, overlap or overflow at 375px mobile width? Test at 375px before considering any UI complete.
4. **Color scheme**: Are all colors from CSS variables, not hardcoded hex/rgb?
5. **External resources**: Validate that image URLs, font links and icon paths are reachable before committing.
6. **Dark mode**: Toggle between light and dark. All text readable? Cards have visible borders/elevation in both modes?
7. **Accessibility**: Focus-visible rings on all interactive elements. No `outline-none` without replacement. Icon-only buttons have `aria-label`.
8. **Reduced motion**: `prefers-reduced-motion` respected. No essential information conveyed only via animation.
9. **Form UX**: Correct `type` and `inputmode` on inputs. Labels on all fields. Errors inline next to fields. Don't block paste.

## Proving the run

A diff cannot show a modal hanging off the edge of a phone, a token that resolves to the
same colour as its background, or an animation that lands wrong. "It looks right in the
diff" is not a verification.

1. Use the available driver's actual navigation, viewport, DOM, screenshot and interaction
   methods. An opened Playwright window without an agent-controllable driver is not an
   autonomous test. If the tooling to screenshot is unavailable, say that.
2. Test the verified local URL at the project's supported mobile and desktop sizes, with a
   fresh navigation or reload where device behavior depends on initial load. Capture the
   real rendered page at 390px and 414px for mobile, since one width is not "mobile", and
   say which viewports were checked.
3. Inspect screenshots of the actual changed surface for trimmed text, unintended overlap, scroll behavior and
   consistent spacing. Check focus/keyboard operation, supported themes and reduced motion.
4. Operate the affected flow and verify its user behavior, resulting state and reload, including loading,
   empty, error and permission states where applicable. A screenshot is necessary for a
   visible change, but neither it nor visual appeal proves that a control works.
5. Measure contrast against the rendered composite background. An opaque card does not prove
   its text has sufficient contrast, and a static tool does not always assume white. Inspect
   both elements on cards and those over images or transparent surfaces, and keep the
   measurement method and unsupported cases explicit.
6. For a whole product, or before shipping any UI change, run the `unslop` skill: it sweeps
   every route at 390, 414, 1280 and 2200 and measures control rows, glued controls, double
   borders, cut-off page bars, gutters, tap targets, truncation and rhythm against named thresholds, so the
   screenshots you inspect come with numbers.
7. Bind the evidence to the tested version and environment.

## Claude Design: the canvas surface

Claude Design is a canvas product where the design exists before any repo does. Reach for it
for wireframes, decks and marketing collateral. Stay in code for anything already living in
a component tree. Re-read Anthropic's docs before quoting its plan tiers or release status:
an Enterprise seat is not evidence of access.

**A handoff bundle is a proposal about surface, not a spec for mechanism.** It is
authoritative about palette, type, layout and the shape of a row, and silent on navigation,
state and what a control does. Where the bundle conflicts with logic already built and
vetted, the logic wins and the conflict gets written down rather than silently resolved.

## Other skills

New designs use semantic tokens and handle all states, per `standards`. Design issues flagged here
inform the UI/UX agent in `audit`. `brainstorm` validates feature proposals against the
design system.
