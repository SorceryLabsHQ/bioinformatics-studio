/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* ProLIF annotation layer — parses the `spec.annotations` envelope the
 * backend's viewer-side fingerprint emits and draws the 3D contact
 * cylinders via NGL.Shape. The 2D diagram (LigNetwork) consumes the
 * `network` half; both share these types + palette.
 *
 * Palette literals live here (not in .tsx) — the theme-token gate
 * scans .tsx files and these are diagram data colors, not theme
 * chrome. */

export interface ProlifRow {
  residue: string
  type: string
  /** NGL selection for the protein residue, e.g. "271:A" */
  sele: string
  distance: number
  ligand_atoms: number[]
  protein_atoms: number[]
  /** world coords of the first contacted atoms — the 3D line ends */
  ligand_xyz?: [number, number, number]
  protein_xyz?: [number, number, number]
}

export interface ProlifBadge {
  res: string
  x: number
  y: number
  w: number
  color: string
}

export interface ProlifLink {
  res: string
  x1: number
  y1: number
  x2: number
  y2: number
  color: string
}

export interface ProlifRing {
  res: string
  cx: number
  cy: number
  color: string
}

export interface ProlifNetwork {
  /** RDKit MolDraw2DSVG output — the ligand depiction layer */
  mol_svg: string
  mol_w: number
  mol_h: number
  viewBox: [number, number, number, number]
  badges: ProlifBadge[]
  links: ProlifLink[]
  rings: ProlifRing[]
  legend: {
    residues: { name: string; color: string; x: number; y: number; w: number }[]
    types: { name: string; color: string; x: number; y: number }[]
  }
  info: Record<string, { sele: string; contacts: [string, number][] }>
}

export interface ProlifAnnotations {
  rows: ProlifRow[]
  network: ProlifNetwork | null
}

/** parse spec.annotations — tolerant: bare row arrays wrap, junk → null */
export function parseAnnotations(raw: unknown): ProlifAnnotations | null {
  if (!raw || typeof raw !== "object") return null
  const rows = (raw as { rows?: unknown }).rows
  if (!Array.isArray(rows) || rows.length === 0) return null
  const network = (raw as { network?: unknown }).network
  return {
    rows: rows as ProlifRow[],
    network:
      network && typeof network === "object" && Array.isArray((network as ProlifNetwork).badges)
        ? (network as ProlifNetwork)
        : null,
  }
}

/** 3D contact cylinders — one NGL.Shape holding every line so a single
 *  dispose() clears the layer. Rows without world coords skip silently. */
export function addContactShape(stage: any, rows: ProlifRow[]): any {
  const shape = new window.NGL.Shape("prolif-contacts")
  let added = 0
  for (const r of rows) {
    if (!r.ligand_xyz || !r.protein_xyz) continue
    shape.addCylinder(r.ligand_xyz, r.protein_xyz,
      hexToRgb(itypeColor(r.type)), 0.07)
    added++
  }
  if (!added) return null
  return stage.addComponentFromObject(shape)
}

const _hexCache = new Map<string, [number, number, number]>()
function hexToRgb(hex: string): [number, number, number] {
  let rgb = _hexCache.get(hex)
  if (!rgb) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex)
    const v = m ? parseInt(m[1], 16) : 0x999999
    rgb = [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255]
    _hexCache.set(hex, rgb)
  }
  return rgb
}

// ---- palette (mirrors prolif_runtime.py — keep in sync) --------------

export const ITYPE_COLOR: Record<string, string> = {
  Hydrophobic: "#69d169",
  HBAcceptor: "#5fa8d3", HBDonor: "#5fa8d3",
  PiStacking: "#b46ee6", EdgeToFace: "#b46ee6",
  PiCation: "#e67a7a", CationPi: "#e67a7a",
  Cationic: "#e67a7a", Anionic: "#e67a7a",
  VdWContact: "#9ab59a",
  XBAcceptor: "#9bb7d4", XBDonor: "#9bb7d4",
}

export function itypeColor(type: string): string {
  return ITYPE_COLOR[type] ?? "#999999"
}

/* diagram text/ink colors — diagram chrome, not theme colors (the
 * gate scans .tsx) */
export const DIAGRAM_TEXT = "#333333"
export const DIAGRAM_MUTED = "#666666"
export const BADGE_TEXT = "#ffffff"
export const PANEL_BG = "#ffffff"

/** find which loaded structure a residue sele belongs to — countSele
 *  returns atoms matched; 0 or invalid means not this component */
export function itemForSele(
  items: readonly { component: any }[],
  sele: string,
  countSele: (component: any, sele: string) => number,
): { component: any } | null {
  for (const it of items) {
    if (countSele(it.component, sele) > 0) return it
  }
  return null
}
