/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Renderer-free logic for the NGL viewer UI — selection strings,
 * keyboard selection movement, ruler ticks, PDB-id validation and CSV
 * export. No NGL / React imports so every function is unit-testable. */

import type { InterfaceHit, SeqResidue, SeqSel } from "./types"

// ------------------------------------------------------- selection ----

/** NGL selection string for a residue range ("10-30:A"), '' if none */
export function seqSeleString(sel: SeqSel | null): string {
  if (!sel) return ""
  const [lo, hi] = sel.a <= sel.b ? [sel.a, sel.b] : [sel.b, sel.a]
  const range = lo === hi ? `${lo}` : `${lo}-${hi}`
  return sel.chain ? `${range}:${sel.chain}` : range
}

/** is `resno` inside the selection (and on the same chain)? */
export function inSelection(
  sel: SeqSel | null,
  chain: string,
  resno: number,
): boolean {
  if (!sel || sel.chain !== chain) return false
  return resno >= Math.min(sel.a, sel.b) && resno <= Math.max(sel.a, sel.b)
}

/** residues of `chain` actually covered by the selection (gaps in
 *  numbering don't count) */
export function selectionCount(
  sel: SeqSel | null,
  residues: SeqResidue[],
): number {
  if (!sel) return 0
  return residues.filter((r) => inSelection(sel, r.chain, r.resno)).length
}

export type SeqKey = "left" | "right" | "home" | "end"

/** Keyboard selection on a chain: arrows move the selection's moving
 *  end (`b`); with `extend` the anchor (`a`) stays, otherwise the
 *  selection collapses to the new residue. With nothing selected the
 *  first/last residue is picked. */
export function moveSelection(
  sel: SeqSel | null,
  chain: string,
  residues: SeqResidue[],
  key: SeqKey,
  extend: boolean,
): SeqSel | null {
  if (residues.length === 0) return sel
  const last = residues.length - 1
  const cur =
    sel && sel.chain === chain
      ? residues.findIndex((r) => r.resno === sel.b)
      : -1
  let next: number
  if (key === "home") next = 0
  else if (key === "end") next = last
  else if (cur < 0) next = key === "right" ? 0 : last
  else next = Math.max(0, Math.min(last, cur + (key === "right" ? 1 : -1)))
  const resno = residues[next].resno
  const anchor = extend && sel && sel.chain === chain ? sel.a : resno
  return { chain, a: anchor, b: resno }
}

/** indexes (+ residue numbers) that carry a ruler label — every
 *  `every`-th residue number, plus the first residue of the chain */
export function rulerTicks(
  residues: SeqResidue[],
  every = 10,
): { index: number; resno: number }[] {
  const out: { index: number; resno: number }[] = []
  residues.forEach((r, index) => {
    if (r.resno % every === 0 || index === 0) out.push({ index, resno: r.resno })
  })
  return out
}

// ---------------------------------------------------------- inputs ----

const PDB_ID = /^[0-9][0-9A-Z]{3}$/

export function normalizePdbId(raw: string): string {
  return raw.trim().toUpperCase()
}

export function isValidPdbId(raw: string): boolean {
  return PDB_ID.test(normalizePdbId(raw))
}

// ------------------------------------------------------ interfaces ----

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`

export function interfacesToCsv(hits: InterfaceHit[]): string {
  const rows = [
    [
      "interface",
      "side_a",
      "side_b",
      "min_dist_angstrom",
      "a_contact_atoms",
      "b_contact_atoms",
      "a_residues",
      "b_residues",
    ].join(","),
    ...hits.map((h, i) =>
      [
        i + 1,
        csvCell(h.aLabel),
        csvCell(h.bLabel),
        h.minDist.toFixed(2),
        h.aCount,
        h.bCount,
        csvCell(h.aResidues.join("; ")),
        csvCell(h.bResidues.join("; ")),
      ].join(","),
    ),
  ]
  return rows.join("\n")
}

/** "3 structures", "1 structure" */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`
}
