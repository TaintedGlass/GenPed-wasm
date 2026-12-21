---
name: GenPed
description: Local-first pedigree workbench — clinical chart, six-model verdict matrix, genomics beside the pedigree
colors:
  ground: "light-dark(#e5eae4, #141715)"
  paper: "light-dark(#fbfcf8, #1b201d)"
  panel: "light-dark(#f2f5f0, #212724)"
  panel-deep: "light-dark(#edf1ec, #181c1a)"
  ink: "light-dark(#17261f, #e9eeea)"
  ink-soft: "light-dark(#3a4c43, #c6cec8)"
  muted: "light-dark(#526358, #a3b0a7)"
  line: "light-dark(#c9d2ca, #3e4842)"
  line-strong: "light-dark(#a9b8ae, #566159)"
  line-control: "light-dark(#71857a, #6b786f)"
  accent: "light-dark(#0d5f4c, #74d7b8)"
  accent-soft: "light-dark(#d3e6e2, #1c3833)"
  accent-line: "light-dark(#a8c6ba, #35604f)"
  accent-deep: "light-dark(#0b5243, #95e4c9)"
  alert: "light-dark(#a51b33, #ff9daa)"
  alert-soft: "light-dark(#f4dfe2, #3b2026)"
  alert-line: "light-dark(#e3bcc3, #5f333c)"
  on-alert: "light-dark(#fbfcf8, #141715)"
  warn: "light-dark(#8a5a00, #e6b96a)"
  warn-soft: "light-dark(#f3e8cf, #3a2f19)"
  warn-line: "light-dark(#dcc79c, #5e4b23)"
  warn-deep: "light-dark(#5c3e00, #f2d297)"
  ok: "light-dark(#146b4f, #86dab0)"
  ok-soft: "light-dark(#dcecd7, #24351f)"
typography:
  sans:
    fontFamily: "\"Public Sans\", ui-sans-serif, system-ui, -apple-system, \"Segoe UI\", \"Segoe UI Symbol\", \"Apple Symbols\", Roboto, Helvetica, Arial, \"DejaVu Sans\", \"Noto Sans\", \"Noto Sans Symbols2\", sans-serif"
  mono:
    fontFamily: "\"JetBrains Mono\", ui-monospace, SFMono-Regular, Menlo, Consolas, \"Liberation Mono\", \"DejaVu Sans Mono\", \"Noto Sans Mono\", \"Noto Sans Symbols2\", monospace"
  2xs:
    fontFamily: "{typography.sans.fontFamily}"
    fontSize: "11px"
  xs:
    fontFamily: "{typography.sans.fontFamily}"
    fontSize: "12px"
  sm:
    fontFamily: "{typography.sans.fontFamily}"
    fontSize: "13px"
  md:
    fontFamily: "{typography.sans.fontFamily}"
    fontSize: "14px"
    lineHeight: 1.45
  lg:
    fontFamily: "{typography.sans.fontFamily}"
    fontSize: "17px"
  xl:
    fontFamily: "{typography.sans.fontFamily}"
    fontSize: "22px"
rounded:
  xs: "4px"
  sm: "8px"
  lg: "12px"
spacing:
  sp-1: "4px"
  sp-2: "8px"
  sp-3: "12px"
  sp-4: "16px"
  sp-5: "20px"
  sp-6: "24px"
  sp-8: "32px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.paper}"
    rounded: "{rounded.xs}"
    padding: "8px 12px"
  button-primary-hover:
    backgroundColor: "{colors.accent-deep}"
    textColor: "{colors.paper}"
    rounded: "{rounded.xs}"
    padding: "8px 12px"
  button-small:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.xs}"
    padding: "8px 12px"
  button-small-hover:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.accent}"
    rounded: "{rounded.xs}"
    padding: "8px 12px"
  status-compatible:
    backgroundColor: "{colors.ok-soft}"
    textColor: "{colors.ok}"
    rounded: "{rounded.xs}"
  status-ruledout:
    backgroundColor: "{colors.alert-soft}"
    textColor: "{colors.alert}"
    rounded: "{rounded.xs}"
  status-conditional:
    backgroundColor: "{colors.warn-soft}"
    textColor: "{colors.warn}"
    rounded: "{rounded.xs}"
  status-toocomplex:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.xs}"
  panel:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
---

# Design System: GenPed

## Overview

**Creative North Star: "The Clinical Chart"**

GenPed's incumbent interface is a quiet, paper-and-ink workbench: dotted graph paper under a hand-drawn-feeling SVG pedigree, a pale green-grey shell, and a single deep-green accent used sparingly for selection, focus, and the primary action. The system is token-driven end to end — every colour is one `light-dark()` pair on `:root`, so the dark theme is the same token block resolved the other way, and print forces the light side back on. Density is high but disciplined: one 4px-based spacing rhythm, one radius scale, one type ramp, three text roles and nothing else.

The pedigree notation is the signature surface and it is shape-first, never colour-first: a square is male, a circle female, a diamond sex-not-recorded; filled, hollow, hollow-dashed, and hollow-with-a-centre-dot say affected, unaffected, not recorded, and known carrier without relying on hue. Verdicts follow the same rule — colour chips always carry text, and the no-verdict state is drawn with a dashed border so incompleteness is visible in greyscale.

**Key Characteristics:**

- Light-first `light-dark()` token pairs; dark theme is the same tokens, not a second palette.
- One accent (`--accent`), three text roles (`--ink`, `--ink-soft`, `--muted`), three hairline grades (`--line`, `--line-strong`, `--line-control`).
- Self-hosted Public Sans + JetBrains Mono subsets with symbol-capable system fallbacks; no web-font CDN.
- Shape carries meaning in the pedigree and the verdict chips; forced-colours mode keeps every distinction after the palette is replaced.
- Flat at rest; shadows appear only on floating layers (menus, dialogs, zoom controls).

## Colors

A muted green-grey paper system: sage grounds, near-white paper, a deep botanical-green accent, and status tints (green ok, amber warn, rose alert) that stay desaturated enough to sit beside the accent without competing with it. Every token is declared once as `light-dark(light, dark)`; `color-scheme: light dark` follows the OS until the user picks Light or Dark, which sets `data-theme` on the root.

### Primary

- **Accent Green**: the single interactive colour — primary buttons, focus rings, selection fills, links, the proband's dashes are ink but selection is accent. Used on at most a handful of elements per screen; its rarity is what makes selection legible.

### Neutral

- **Ground / Paper / Panel / Panel-deep**: the four-step surface ladder from page ground through the chart paper to recessed panels (sticky table heads, library rows).
- **Ink / Ink-soft / Muted**: the only three text roles. Muted clears WCAG AA on the lightest ground it appears on (5.04:1); a new grey needs a reason, never "it looked slightly better".
- **Line / Line-strong / Line-control**: decorative hairlines vs. the one control boundary grade — `--line-control` is measured ≥3:1 against its surface (WCAG 1.4.11) because it is the edge of every input, select, button, segment, and checkbox.

### Status (paired text + tint + shape)

- **Ok tint** (`--ok` on `--ok-soft`): Compatible verdicts, successful imports, positive evidence.
- **Alert tint** (`--alert` on `--alert-soft`, `--on-alert` for text on the solid fill): RuledOut verdicts, errors, destructive actions.
- **Warn tint** (`--warn` on `--warn-soft`): Conditional verdicts, warnings, low-quality calls.
- **TooComplex**: deliberately neutral — `--ink-soft` on `--panel` with a **dashed** border, so "no verdict reached" is formally distinct from both good news and a rule-out.

### Named Rules

**The Three Text Roles Rule.** Body text is `--ink`, secondary text `--ink-soft`, captions `--muted`. No fourth grey is introduced for vibes.

**The Control Edge Rule.** Interactive boundaries use `--line-control`, never the decorative hairlines — a control you cannot see the edge of fails before it is clicked.

## Typography

**Display/Body Font:** Public Sans (self-hosted Latin subset, weights 400–700) with system fallbacks ending in DejaVu Sans / Noto Sans / Noto Sans Symbols2 plus Segoe UI Symbol / Apple Symbols, which supply the scientific glyphs (ᵃ ᴬ φ ≥ ≤) the subset lacks. The source font files are not in this repository, so the subsets are shipped as-is; on a machine with none of those capable fallback families a missing glyph may fall back to tofu. The same stack is written into the SVG exports so an exported chart keeps the fallback chain.
**Mono Font:** JetBrains Mono (self-hosted subset) — one mono face everywhere so numeric columns do not change shape per OS.

**Character:** A neutral grotesque at small sizes with tabular-feeling mono for data; headings never outrank the heading above them.

### Hierarchy

One six-step ramp (`--fs-*`), defined in rem so text-only browser scaling reaches the whole interface; roles map onto it, they do not invent sizes (values shown at a 16px root):

- **2xs (11px)** — micro-labels, keycaps, dense captions.
- **xs (12px)** — buttons, segmented controls, table cells, status chips.
- **sm (13px)** — panel sub-heads, mode names, secondary values.
- **md (14px)** — body text (line-height 1.45), the default.
- **lg (17px)** — panel/section headings, chart name, large data values (posteriors keep their size; numbers are not headings).
- **xl (22px)** — case and dialog titles.

Weights are 400 (body), 500 (headings and quiet labels), and 600 (the emphasis weight: chips, statuses, names, and active controls). No UI text uses 700; the default bold of `strong`/`h*` is overridden where it would exceed 600.

## Layout

A fixed three-column shell — saved-chart rail (`--rail-w`, 240px) · chart workspace · Inspector (340px) — under a topbar and above a footer, inside a full-height grid. The rail width is one token so hiding the Inspector never makes the rail jump. Breakpoints (documented in the token block because custom properties cannot be used in `@media`): 1320 and 1120 tighten the shell (rail 226px/208px, inspector 320px/288px); 840 collapses to a single column with the chart first, inspector below, library last; 460 is the phone layout; 680, 720 (teaching-case menu docks), 380, plus `max-height: 800` refinements. The interface is supported 320px to 1440px wide. The genomics workspace reuses the same rail token in its own two-column grid and collapses at the same 840/460 steps.

Print is a layout, not an afterthought: interactive chrome is hidden, the Inspector prints after the chart (`break-before: page`), rows avoid page breaks, and table heads repeat.

## Elevation & Depth

Flat by default — surfaces separate by tonal steps (`--ground` → `--paper` → `--panel`) and hairlines, not shadows. Shadows belong only to floating layers and shade with `--shadow-ink` (black in dark mode, so a shadow never glows white): menus and popovers lift with a soft drop (`0 14px 30px -18px color-mix(in srgb, var(--shadow-ink) 50%, transparent)`), dialogs lift further (`0 26px 70px -24px … 60%`), the zoom control chip carries a small one (`0 2px 8px -2px … 15%`), and modal backdrops dim with the one `--backdrop` token. Selection inside segmented controls is an inset rule, not a shadow.

### Named Rules

**The Flat-By-Default Rule.** A resting panel has no shadow. If it floats, is modal, or is being pressed, it may earn one.

## Shapes

One radius scale, nested by subtraction (inner corner = outer minus padding): **4px** (`--r-xs`) for controls, badges, keycaps, segments, and chips; **8px** (`--r-sm`) for cards, popovers, and menus; **12px** (`--r-lg`) for panels and sheets; **50%** (`--r-circle`) for circles. There is deliberately no pill. Borders are 1px everywhere; the genotype/status chips are small rounded rectangles with a 1px border in their status line colour.

The pedigree notation is the form language: square (36×40, rx 0.5) male, circle (r 20.5) female, diamond (46×46 diagonals) sex not recorded; relationship lines join partners, descent lines drop to children, consanguineous matings double the partner line, deceased carries a diagonal slash, the selected person an arrow, conflicts a ring, MZ/DZ twins a compact badge. Dashes mean "not recorded or unknown" only; used/absent action chips are solid. All shapes use inline SVG attributes so exports are self-contained. In forced-colours mode the same marks survive as filled (affected) / open (unaffected) / dashed (unknown).

**The Shape-Before-Hue Rule.** If a distinction matters, draw it — fill, dash, dot, slash, ring — before you colour it. Colour is the second signal, never the only one.

## Components

### Buttons

- **Shape:** 4px radius; every press answers back (`translateY(1px) scale(0.96)`, 120ms on `--ease`), removed under reduced-motion.
- **Primary:** solid `--accent` fill, `--paper` text, 8px 16px padding, 13px weight 500; hover deepens to `--accent-deep`; disabled is a neutral readable state — `--panel` fill, `--line-control` edge, `--muted` label, `not-allowed` cursor, no opacity fade.
- **Small/default:** `--paper` fill, 1px `--line-control` border, `--ink-soft` text, 8px 12px padding, 12px; hover fills `--accent-soft` with `--accent` text and `--accent-line` border; `.is-active` is solid accent.
- **Icon/text buttons:** borderless chrome (topbar, table sort, close affordances) sharing the same press/focus behaviour.

### Chips & Status

- **Style:** 12px text, 2px 4px padding, 1px border, 4px radius, nowrap.
- **Compatible:** ok text on ok-soft, accent-line border. **RuledOut:** alert on alert-soft, alert-line border. **Conditional:** warn on warn-soft, warn-line border. **TooComplex:** ink-soft on panel, dashed line border — incompleteness is drawn, not implied.
- Genotype/status chips in the genomics workspace follow the same tint pairs (ok / warn / neutral / alert) with `--line-strong` outlines for the neutral states.

### Cards / Panels

- **Corner style:** 12px panels, 8px cards/popovers.
- **Background:** `--paper` for the chart sheet and Inspector; `--panel` for recessed detail blocks (mode detail, library items); `--panel-deep` for sticky table heads.
- **Border:** 1px `--line` (decorative) or `--line-strong` (heads, emphasized edges).
- **Internal padding:** the 4px spacing scale (`--sp-*`: 4/8/12/16/20/24/32).

### Inputs / Fields

- **Style:** `--paper` fill, 1px `--line-control` border, 4px radius, `--ink` text; mono face for numeric/genomic fields.
- **Focus:** the global `:focus-visible` ring — `2px solid var(--accent)`, 2px offset — on every control, never removed; segmented controls draw it inset (-2px) so the ring does not clip.
- **Selection segments:** pressed state is accent-soft fill + `--ink` 600 weight + inset bottom rule (`box-shadow: inset 0 -2px 0 var(--accent)`) — selection reads as chosen, not as a submit button.

### Navigation

- **Style:** workspace tabs (Pedigree / Genomics / Inheritance) with a text tab strip above the chart; active tab gets an accent underline/fill; the saved-chart rail sits directly under the logo with Pinned group first; the Inspector rail switcher (Person / Models / Genotypes / Settings) is a segmented control.
- **Focus:** visible accent outline on tabs and tab-close buttons; the strip scrolls horizontally and selecting a tab brings it into view.

### Signature: the Pedigree Canvas

A hand-authored, keyboard-operable SVG on dotted graph paper (the 22px dot grid is drawn inside the SVG sheet in `--line`; the frame around it is plain `--paper`). Nodes are focusable `<g>` elements with `role`/`aria-label` ("I-1, not recorded, unaffected…"); `:focus-visible` rings the node shape in accent. Typographic labels sit under each symbol; the pedigree key (affected / unaffected / not recorded / known carrier, twin badge, sex shapes) prints under the canvas. Zoom is wheel-around-pointer plus click-to-zoom mode with inline level controls — the canvas itself never scrolls the page.

### Signature: The Inspector

The analysis rail: mode matrix rows (name, code, explanation, posterior bar, status chip), focused-model detail panel, genotype bars, offspring-risk table, sliders for model assumptions, and the selected-person editor (segmented sex/phenotype controls, partner/twin selects). The focused row is marked by an inset accent rule; conflicted people are ringed on the chart and named in chips.

## Do's and Don'ts

### Do:
- **Do** resolve every colour through the `:root` `light-dark()` tokens — a literal hex in a component breaks dark mode and print at once.
- **Do** pair every status colour with its text label and, where the incumbent draws one, its shape (dashed TooComplex border, dashed unknown phenotype, carrier dot).
- **Do** keep `:focus-visible` outlines everywhere; in forced-colours mode the ring becomes system `Highlight`.
- **Do** respect the type ramp and the three text roles; use mono for columns of numbers.
- **Do** keep the print stylesheet honest: light scheme forced, chrome hidden, Inspector paginated after the chart.

### Don't:
- **Don't** invent a fourth text grey, a second accent, or a pill radius — the one-accent, three-role, one-radius-scale economy is the system.
- **Don't** colour-code without a shape or label backup; forced-colours users get palette replacement, not your hues.
- **Don't** add resting shadows to panels; float/motion is earned by menus, dialogs, and press states only.
- **Don't** merge observed and inferred states visually — unrecorded stays dashed/open and unrecorded phenotypes stay unrecorded in every surface that shows them.
