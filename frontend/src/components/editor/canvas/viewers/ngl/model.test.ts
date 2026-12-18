/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import {
  inSelection,
  interfacesToCsv,
  isValidPdbId,
  moveSelection,
  normalizePdbId,
  plural,
  rulerTicks,
  selectionCount,
  seqSeleString,
} from "./model"
import { ALL_LIGANDS, colorLabel, reprLabel, SELE_REPRS, VIEWER_COLORS, VIEWER_REPRS } from "./constants"
import type { InterfaceHit, SeqResidue } from "./types"

const res = (resnos: number[], chain = "A"): SeqResidue[] =>
  resnos.map((resno) => ({ resno, chain, letter: "G", contact: false }))

describe("seqSeleString", () => {
  it("null → empty", () => expect(seqSeleString(null)).toBe(""))
  it("single residue", () =>
    expect(seqSeleString({ chain: "A", a: 7, b: 7 })).toBe("7:A"))
  it("range, either drag direction", () => {
    expect(seqSeleString({ chain: "A", a: 10, b: 30 })).toBe("10-30:A")
    expect(seqSeleString({ chain: "A", a: 30, b: 10 })).toBe("10-30:A")
  })
  it("chainless structures omit the chain suffix", () =>
    expect(seqSeleString({ chain: "", a: 1, b: 4 })).toBe("1-4"))
})

describe("inSelection / selectionCount", () => {
  const sel = { chain: "A", a: 12, b: 10 }
  it("inclusive on both ends, order-insensitive", () => {
    expect(inSelection(sel, "A", 10)).toBe(true)
    expect(inSelection(sel, "A", 12)).toBe(true)
    expect(inSelection(sel, "A", 13)).toBe(false)
  })
  it("other chain / no selection never matches", () => {
    expect(inSelection(sel, "B", 11)).toBe(false)
    expect(inSelection(null, "A", 11)).toBe(false)
  })
  it("counts covered residues, ignoring numbering gaps", () => {
    expect(selectionCount(sel, res([9, 10, 12, 15]))).toBe(2)
    expect(selectionCount(null, res([1, 2]))).toBe(0)
  })
})

describe("moveSelection", () => {
  const r = res([1, 2, 3, 4, 5])
  it("empty chain → selection unchanged", () => {
    const sel = { chain: "A", a: 1, b: 1 }
    expect(moveSelection(sel, "A", [], "right", false)).toBe(sel)
  })
  it("nothing selected: right picks first, left picks last", () => {
    expect(moveSelection(null, "A", r, "right", false)).toEqual({ chain: "A", a: 1, b: 1 })
    expect(moveSelection(null, "A", r, "left", false)).toEqual({ chain: "A", a: 5, b: 5 })
  })
  it("arrow moves and collapses the selection", () => {
    expect(moveSelection({ chain: "A", a: 2, b: 3 }, "A", r, "right", false)).toEqual({
      chain: "A", a: 4, b: 4,
    })
  })
  it("shift extends from the anchor", () => {
    expect(moveSelection({ chain: "A", a: 2, b: 2 }, "A", r, "right", true)).toEqual({
      chain: "A", a: 2, b: 3,
    })
    expect(moveSelection({ chain: "A", a: 2, b: 3 }, "A", r, "left", true)).toEqual({
      chain: "A", a: 2, b: 2,
    })
  })
  it("clamps at both ends", () => {
    expect(moveSelection({ chain: "A", a: 5, b: 5 }, "A", r, "right", false)?.b).toBe(5)
    expect(moveSelection({ chain: "A", a: 1, b: 1 }, "A", r, "left", false)?.b).toBe(1)
  })
  it("home / end jump to the chain boundaries", () => {
    expect(moveSelection({ chain: "A", a: 3, b: 3 }, "A", r, "home", false)?.b).toBe(1)
    expect(moveSelection({ chain: "A", a: 3, b: 3 }, "A", r, "end", true)).toEqual({
      chain: "A", a: 3, b: 5,
    })
  })
  it("a selection on another chain restarts instead of extending", () => {
    expect(moveSelection({ chain: "B", a: 9, b: 9 }, "A", r, "right", true)).toEqual({
      chain: "A", a: 1, b: 1,
    })
  })
  it("walks numbering gaps by index, not by resno", () => {
    expect(moveSelection({ chain: "A", a: 10, b: 10 }, "A", res([10, 20, 30]), "right", false)?.b).toBe(20)
  })
})

describe("rulerTicks", () => {
  it("labels the first residue and every 10th resno", () => {
    const ticks = rulerTicks(res([8, 9, 10, 11, 20, 21]))
    expect(ticks.map((t) => t.resno)).toEqual([8, 10, 20])
    expect(ticks.map((t) => t.index)).toEqual([0, 2, 4])
  })
  it("empty chain → no ticks", () => expect(rulerTicks([])).toEqual([]))
  it("custom interval", () =>
    expect(rulerTicks(res([1, 2, 3, 4, 5]), 5).map((t) => t.resno)).toEqual([1, 5]))
})

describe("PDB id validation", () => {
  it("normalizes case + whitespace", () => expect(normalizePdbId("  1crn ")).toBe("1CRN"))
  it("accepts 4-char ids starting with a digit", () => {
    for (const id of ["1CRN", "4hhb", "7K00", " 1abc "]) expect(isValidPdbId(id)).toBe(true)
  })
  it("rejects everything else", () => {
    for (const id of ["", "CRN", "1CR", "1CRNX", "ABCD", "1CR!", "1 CR"])
      expect(isValidPdbId(id)).toBe(false)
  })
})

describe("interfacesToCsv", () => {
  const hit = (over: Partial<InterfaceHit> = {}): InterfaceHit => ({
    id: "x", aItem: {} as never, bItem: {} as never,
    aLabel: "A", bLabel: "B", aSele: "", bSele: "",
    aCount: 12, bCount: 9, minDist: 3.456,
    aResidues: ["ALA 1:A", "GLY 2:A"], bResidues: ["SER 9:B"],
    reprs: [], shown: false, ...over,
  })
  it("header + one row per interface, 1-based numbering", () => {
    const lines = interfacesToCsv([hit(), hit({ aLabel: "C" })]).split("\n")
    expect(lines).toHaveLength(3)
    expect(lines[0].startsWith("interface,side_a")).toBe(true)
    expect(lines[1]).toBe('1,"A","B",3.46,12,9,"ALA 1:A; GLY 2:A","SER 9:B"')
    expect(lines[2].startsWith('2,"C"')).toBe(true)
  })
  it("escapes embedded quotes", () => {
    expect(interfacesToCsv([hit({ aLabel: 'say "hi"' })])).toContain('"say ""hi"""')
  })
  it("no hits → header only", () =>
    expect(interfacesToCsv([]).split("\n")).toHaveLength(1))
})

describe("plural", () => {
  it("handles 0, 1, n", () => {
    expect(plural(0, "chain")).toBe("0 chains")
    expect(plural(1, "chain")).toBe("1 chain")
    expect(plural(3, "chain")).toBe("3 chains")
  })
})

describe("option lists", () => {
  it("values are unique and non-empty (Radix Select requirement)", () => {
    for (const list of [VIEWER_REPRS, VIEWER_COLORS, SELE_REPRS]) {
      const vals = list.map((o) => o.value)
      expect(new Set(vals).size).toBe(vals.length)
      expect(vals.every((v) => v.length > 0)).toBe(true)
    }
    expect(ALL_LIGANDS).not.toBe("")
  })
  it("selection reprs are a subset of all reprs", () => {
    const all = new Set(VIEWER_REPRS.map((o) => o.value))
    expect(SELE_REPRS.every((o) => all.has(o.value))).toBe(true)
  })
  it("labels resolve, unknown values fall through unchanged", () => {
    expect(reprLabel("ball+stick")).toBe("Ball & stick")
    expect(colorLabel("sstruc")).toBe("Secondary structure")
    expect(reprLabel("mystery")).toBe("mystery")
  })
})
