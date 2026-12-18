/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Deck model — the JSON document behind a .pptx tab. Coordinates are
 * stage pixels at 96dpi (a 13.33x7.5in widescreen deck is 1280x720);
 * OOXML EMUs convert at the import/export boundary only. Element order
 * in the array IS the z-order (later = on top). */

export type StageSize = { w: number; h: number }

export interface DeckDoc {
  v: 1
  /** stage size in px — widescreen default is 1280x720 */
  size: StageSize
  slides: Slide[]
  meta?: { title?: string; author?: string }
}

export interface Slide {
  id: string
  elements: SlideElement[]
  background?: SlideBackground
  /** speaker notes, plain text */
  notes?: string
}

export type SlideBackground =
  | { type: "color"; color: string }
  | {
      type: "gradient"
      gradientType: "linear" | "radial"
      angle?: number
      stops: { pos: number; color: string }[]
    }
  | { type: "image"; src: string }

/* ---- shared style fields ------------------------------------------------ */

export interface Fill {
  type: "none" | "solid" | "gradient"
  color?: string
  gradientType?: "linear" | "radial"
  angle?: number
  stops?: { pos: number; color: string }[]
}

export interface Outline {
  color?: string
  width?: number // px
  style?: "solid" | "dashed" | "dotted"
}

export interface Shadow {
  offsetX: number
  offsetY: number
  blur: number
  color: string
}

/* ---- elements ------------------------------------------------------------ */

interface ElBase {
  id: string
  /** stage px */
  left: number
  top: number
  width: number
  height: number
  /** degrees clockwise */
  rotate: number
  opacity?: number // 0..1
  flipH?: boolean
  flipV?: boolean
  locked?: boolean
  hidden?: boolean
  /** external hyperlink (http…) or "slide:<id>" */
  link?: string
  /** freeform name (from pptx cNvPr name) */
  name?: string
}

export type TextAlign = "left" | "center" | "right" | "justify"

/** Inline text model — a flat list of runs inside paragraphs. HTML is
 * deliberately avoided: rendering and pptx export stay lossless. */
export interface TextRun {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: string
  fontSize?: number // pt
  fontFamily?: string
  link?: string
}

export interface TextParagraph {
  runs: TextRun[]
  align?: TextAlign
  /** bullet indent level, 0 = none, >0 = bulleted */
  bullet?: boolean
  lineHeight?: number // multiplier
  spaceAfter?: number // pt
}

export interface TextEl extends ElBase {
  type: "text"
  paragraphs: TextParagraph[]
  /** defaults for runs that don't set their own */
  fontSize?: number
  fontFamily?: string
  color?: string
  align?: TextAlign
  /** vertical anchor inside the box */
  valign?: "top" | "middle" | "bottom"
  /** shrink box to content on export ("spAutoFit") */
  autoFit?: boolean
  fill?: Fill
  outline?: Outline
  shadow?: Shadow
  padding?: number // px inset
}

export interface ImageEl extends ElBase {
  type: "image"
  /** data: URI, http URL, or workspace-relative path resolved by the view */
  src: string
  sizing: "cover" | "contain" | "stretch"
  /** 0..1 crop fractions applied before sizing (pptx srcRect) */
  crop?: { l: number; t: number; r: number; b: number }
}

export type ShapeKind =
  | "rect"
  | "roundRect"
  | "round1Rect"
  | "round2SameRect"
  | "ellipse"
  | "triangle"
  | "rtTriangle"
  | "diamond"
  | "parallelogram"
  | "trapezoid"
  | "pentagon"
  | "hexagon"
  | "octagon"
  | "star5"
  | "chevron"
  | "arrow"
  | "arrowLeft"
  | "arrowUp"
  | "arrowDown"
  | "arrowBoth"
  | "donut"
  | "pie"
  | "plus"
  | "heart"
  | "cloud"
  | "can"
  | "cube"
  | "custom"

export interface ShapeEl extends ElBase {
  type: "shape"
  shape: ShapeKind
  /** SVG path in a 0..100 viewBox — set when shape === "custom" or for
   *  geometries we don't have a preset for */
  path?: string
  fill?: Fill
  outline?: Outline
  shadow?: Shadow
  /** optional embedded text */
  paragraphs?: TextParagraph[]
  fontSize?: number
  fontFamily?: string
  color?: string
  align?: TextAlign
  valign?: "top" | "middle" | "bottom"
  padding?: number
}

export interface LineEl extends ElBase {
  type: "line"
  /** start/end in stage px — element box is the bounding rect */
  x1: number
  y1: number
  x2: number
  y2: number
  color: string
  /** stroke width in px */
  lineWidth: number
  style?: "solid" | "dashed" | "dotted"
  /** arrowheads */
  arrowStart?: "none" | "arrow" | "triangle" | "oval"
  arrowEnd?: "none" | "arrow" | "triangle" | "oval"
  /** freeform polyline override (normalized 0..1 of the box) */
  points?: { x: number; y: number }[]
}

export interface TableCell {
  text: string
  bold?: boolean
  italic?: boolean
  color?: string
  fontSize?: number
  align?: TextAlign
  fill?: string
  colspan?: number
  rowspan?: number
  /** covered by a span — render nothing */
  covered?: boolean
}

export interface TableEl extends ElBase {
  type: "table"
  rows: TableCell[][]
  /** fractions summing to 1 */
  colWidths: number[]
  rowHeights: number[]
  border?: Outline
  fontSize?: number
  fontFamily?: string
  color?: string
}

export interface VideoEl extends ElBase {
  type: "video"
  src: string
  poster?: string
}

export interface AudioEl extends ElBase {
  type: "audio"
  src: string
}

/** anything we can't map losslessly — keeps a thumbnail + raw info so
 *  round-tripping doesn't destroy content */
export interface PlaceholderEl extends ElBase {
  type: "placeholder"
  kind: "chart" | "ole" | "group" | "unknown"
  label: string
  /** rendered fallback image if the package carried one */
  src?: string
}

export type SlideElement =
  | TextEl
  | ImageEl
  | ShapeEl
  | LineEl
  | TableEl
  | VideoEl
  | AudioEl
  | PlaceholderEl

export type ElementType = SlideElement["type"]
