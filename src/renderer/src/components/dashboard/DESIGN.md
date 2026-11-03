---
version: "alpha"
name: "DailyWorkMate Token Monitor"
description: "A compact instrument panel for recorded token usage, daily signals and model attribution."
colors:
  primary: "#087F6D"
  signal-light: "#087F6D"
  signal-dark: "#69E3BC"
  blue-light: "#2874BF"
  blue-dark: "#72B9EF"
  amber-light: "#B87514"
  amber-dark: "#E8B76A"
typography:
  label:
    fontFamily: "Microsoft YaHei UI, Segoe UI, sans-serif"
    fontSize: 0.7rem
    fontWeight: 500
    lineHeight: 1.4
  numeric:
    fontFamily: "Cascadia Code, SFMono-Regular, Consolas, monospace"
    fontSize: 1.35rem
    fontWeight: 500
    lineHeight: 1.1
---

## Overview

For people operating several AI models, prioritize consumption, request quality,
daily changes and the model responsible. Use a calm, engineered surface with one
continuous summary/trend/attribution panel. Its signature is the mint daily signal
paired with a ranked, color-coded model rail.

Visual references: [Tremor dashboard](https://github.com/tremorlabs/template-dashboard-oss)
for analytical hierarchy and [LLM Usage Dashboard](https://github.com/kollinger/llm-usage-dashboard)
for local usage and model comparisons. The implementation uses this repository's
React, i18n, stores and native SVG; no external dashboard code or dependencies.

## Colors

Reuse global canvas, surface, text and semantic state tokens from `index.css`.
Scope monitor roles in `monitor.css`: mint signal `--usage-accent` is #087f6d
in light and #69e3bc in dark. Blue is #2874bf/#72b9ef; amber is #b87514/#e8b76a.
Violet and pink use global accents. Series colors always accompany model labels,
rank and percentages. Unavailable history has a hatch pattern.

## Typography

Use the configured app family for CJK and UI text. Local monospace fallbacks
(Cascadia Code, SFMono-Regular, Consolas) distinguish numeric readouts and model IDs.
Use tabular numerals; total consumption is the largest number. No web fonts.

## Layout

Summary strip: total consumption plus requests, success rate and mean latency.
Below it: wide trend chart and narrower model rail. Below the main panel: activity
heatmap and recent requests. Use roughly 20–25 px panel padding.
At 1050 px and below, stack panels and put consumption above three compact metrics.
At 540 px, tighten padding, keep metric baselines aligned and shorten the refresh
button to its labeled icon. Long model names truncate with a full-name title.

## Elevation & Depth

Use quiet borders and tonal inset regions. Only the main panel uses the existing
small shadow. Separate related regions with dividers instead of individual cards.

## Shapes

12 px outer panel corners, 4–7 px controls, 2 px chart bars and heatmap cells.
Lucide icons use consistent strokes. Data marks are SVG/CSS, never bitmap assets.

## Components

Period controls use pressed states; metric and area/bar controls are independent.
Arrow keys/Home/End explore the chart. Heatmap navigation follows calendar cells.
Model rows toggle the chart filter; summaries remain global. Refresh failure keeps
the last snapshot. Missing history never becomes zero or contributes to a comparison.
Loading, empty, no-token reports and partial history retain explanatory text.
Respect reduced motion; keyboard focus uses a visible accent outline.

## Do's and Don'ts

- Preserve local calendar boundaries, actual totals and retained-history gaps.
- Preserve both themes, localized copy, responsive composition and log navigation.
- Do not add decorative animations, fabricated costs or live throughput.
- Avoid repeated metric cards, oversized donuts and tiny nested request cards:
  they compete with the daily trend and consume space needed for model names.
