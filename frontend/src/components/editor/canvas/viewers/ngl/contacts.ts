/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Contact detection shared by the Analyze tab (interface discovery)
 * and the agent `contacts`/`export` ops. Everything here takes NGL
 * structures/items — no React, no stage. */

import type { InterfaceHit, ViewerItem } from "./types"

/** A residue-level contact between two selections: the qualifying
 *  atom sets as '@i,j' selections, their sizes, the closest approach,
 *  and the residue names each side touched. */
export interface ContactRow {
  aItem: ViewerItem
  bItem: ViewerItem
  aLabel: string
  bLabel: string
  aSele: string
  bSele: string
  aCount: number
  bCount: number
  minDist: number
  aResidues: string[]
  bResidues: string[]
}

// Atom-index sets of `seleA` atoms in structA that lie within `radius` of any
// `seleB` atom in structB — works cross-structure and intra-structure (same
// structure, different selections e.g. chain pairs).
export function contactAtomsBetween(
  structA: any, seleA: string,
  structB: any, seleB: string,
  radius: number
): { aSele: string; bSele: string; aCount: number; bCount: number; minDist: number } | null {
  const NGL = window.NGL
  if (!NGL || !structB?.spatialHash) return null
  const atomsA = structA.getAtomSet(new NGL.Selection(seleA)).toArray()
  const bSet = new Set<number>(structB.getAtomSet(new NGL.Selection(seleB)).toArray())
  if (!atomsA.length || !bSet.size) return null
  const aHits = new Set<number>()
  const bHits = new Set<number>()
  let minSq = Infinity
  const ap = structA.getAtomProxy()
  for (const i of atomsA) {
    ap.index = i
    structB.spatialHash.eachWithin(ap.x, ap.y, ap.z, radius, (j: number, dSq: number) => {
      if (bSet.has(j)) {
        aHits.add(i)
        bHits.add(j)
        if (dSq < minSq) minSq = dSq
      }
    })
  }
  if (!aHits.size) return null
  return {
    aSele: '@' + [...aHits].join(','),
    bSele: '@' + [...bHits].join(','),
    aCount: aHits.size,
    bCount: bHits.size,
    minDist: Math.sqrt(minSq),
  }
}

/** Unique residue qualified names containing atoms from a '@i,j,...' atom-index selection */
export function residuesForAtomSele(structure: any, atomSele: string): string[] {
  const out: string[] = []
  const seen = new Set<number>()
  try {
    const atoms = structure.getAtomSet(new window.NGL.Selection(atomSele)).toArray()
    const ap = structure.getAtomProxy()
    const rp = structure.getResidueProxy()
    for (const ai of atoms) {
      ap.index = ai
      const ri = ap.residueIndex
      if (!seen.has(ri)) {
        seen.add(ri)
        rp.index = ri
        out.push(rp.qualifiedName())
      }
    }
  } catch {}
  return out
}

function rowOf(
  aItem: ViewerItem, aLabel: string, aSele: string,
  bItem: ViewerItem, bLabel: string, bSele: string,
  radius: number
): ContactRow | null {
  const res = contactAtomsBetween(
    aItem.component.structure, aSele,
    bItem.component.structure, bSele, radius
  )
  if (!res) return null
  return {
    aItem, bItem, aLabel, bLabel,
    ...res,
    aResidues: residuesForAtomSele(aItem.component.structure, res.aSele),
    bResidues: residuesForAtomSele(bItem.component.structure, res.bSele),
  }
}

/** The interface enumeration the Analyze tab shows: polymer↔polymer
 *  between distinct structures, then chain↔chain within each
 *  structure (skipped for single-chain or pathological >24-chain
 *  assemblies). */
export function interfaceRows(items: ViewerItem[], radius: number): ContactRow[] {
  const rows: ContactRow[] = []
  // structure ↔ structure (polymer atoms only — ligands would dominate)
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const r = rowOf(items[i], items[i].name, 'polymer', items[j], items[j].name, 'polymer', radius)
      if (r) rows.push(r)
    }
  }
  // chain ↔ chain within each structure
  for (const it of items) {
    const chains = it.chains.map((c) => c.name).filter(Boolean)
    if (chains.length < 2 || chains.length > 24) continue
    for (let a = 0; a < chains.length; a++) {
      for (let b = a + 1; b < chains.length; b++) {
        const r = rowOf(
          it, `${it.name} :${chains[a]}`, `:${chains[a]} and polymer`,
          it, `${it.name} :${chains[b]}`, `:${chains[b]} and polymer`, radius
        )
        if (r) rows.push(r)
      }
    }
  }
  return rows
}

/** Agent-facing sweep: `a` atoms vs `b` atoms within each structure,
 *  plus cross-structure a→b for every ordered pair. Defaults match a
 *  ligand-pocket query: everything around ligands. */
export function selectionRows(
  items: ViewerItem[],
  radius: number,
  aSele = 'ligand',
  bSele = 'polymer'
): ContactRow[] {
  const rows: ContactRow[] = []
  for (const it of items) {
    const r = rowOf(it, `${it.name} · ${aSele}`, aSele, it, `${it.name} · ${bSele}`, bSele, radius)
    if (r) rows.push(r)
  }
  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < items.length; j++) {
      if (i === j) continue
      const r = rowOf(
        items[i], `${items[i].name} · ${aSele}`, aSele,
        items[j], `${items[j].name} · ${bSele}`, bSele, radius
      )
      if (r) rows.push(r)
    }
  }
  return rows
}

const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`

/** Plain-object form for transport/CSV — drops the live item refs. */
export function contactRowData(r: ContactRow) {
  return {
    a: r.aLabel,
    b: r.bLabel,
    min_dist_angstrom: +r.minDist.toFixed(2),
    a_contact_atoms: r.aCount,
    b_contact_atoms: r.bCount,
    a_residues: r.aResidues,
    b_residues: r.bResidues,
    a_sele: r.aSele,
    b_sele: r.bSele,
  }
}

export function contactRowsToCsv(rows: ContactRow[]): string {
  const head = [
    'side_a', 'side_b', 'min_dist_angstrom',
    'a_contact_atoms', 'b_contact_atoms', 'a_residues', 'b_residues',
    'a_sele', 'b_sele',
  ].join(',')
  const body = rows.map((r) =>
    [
      csvCell(r.aLabel), csvCell(r.bLabel), r.minDist.toFixed(2),
      r.aCount, r.bCount,
      csvCell(r.aResidues.join('; ')), csvCell(r.bResidues.join('; ')),
      csvCell(r.aSele), csvCell(r.bSele),
    ].join(',')
  )
  return [head, ...body].join('\n')
}

/** ContactRow → InterfaceHit (the Analyze tab's display shape). */
export function rowToHit(r: ContactRow, index: number): InterfaceHit {
  const id = r.aItem === r.bItem
    ? `c-${r.aItem.key}-${r.aLabel}-${r.bLabel}`
    : `x-${r.aItem.key}-${r.bItem.key}`
  return { id: `${id}-${index}`, ...r, reprs: [], shown: false }
}
