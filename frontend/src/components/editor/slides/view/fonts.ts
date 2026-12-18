/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Slide font picker list. STUDIO_FONTS are the faces the app bundles
 * via fontsource (index.css) — they render pixel-identical here;
 * Poppins doubles as the title face (600/700 weights ship). The rest
 * are Office-safe fallbacks so a saved .pptx still looks right when
 * opened in PowerPoint/Keynote on a machine without our webfonts. */

export const STUDIO_FONTS = [
  "Poppins",
  "Young Serif",
  "Geist Variable",
  "JetBrains Mono",
  "Courier Prime",
]

export const OFFICE_FONTS = [
  "Arial",
  "Georgia",
  "Times New Roman",
  "Verdana",
  "Trebuchet MS",
  "Courier New",
]

export const SLIDE_FONTS = [...STUDIO_FONTS, ...OFFICE_FONTS]
