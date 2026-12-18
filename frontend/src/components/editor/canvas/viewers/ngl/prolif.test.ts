/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"
import {
  addContactShape,
  itemForSele,
  itypeColor,
  parseAnnotations,
  type ProlifRow,
} from "./prolif"

const ROWS: ProlifRow[] = [
  {
    residue: "LYS271A", type: "Hydrophobic", sele: "271:A",
    distance: 3.4, ligand_atoms: [1, 2], protein_atoms: [100],
    ligand_xyz: [1, 2, 3], protein_xyz: [4, 5, 6],
  },
  {
    residue: "TYR253A", type: "HBDonor", sele: "253:A",
    distance: 2.9, ligand_atoms: [5], protein_atoms: [88],
  },
]

describe("parseAnnotations", () => {
  it("accepts the {rows, network} envelope", () => {
    const network = { badges: [{ res: "LYS271A" }], links: [], mol_svg: "<svg/>" }
    const a = parseAnnotations({ rows: ROWS, network })
    expect(a?.rows).toBe(ROWS)
    expect(a?.network?.badges[0].res).toBe("LYS271A")
  })

  it("returns rows without a network, and null on junk", () => {
    expect(parseAnnotations({ rows: ROWS })?.network).toBeNull()
    expect(parseAnnotations({ rows: [] })).toBeNull()
    expect(parseAnnotations({})).toBeNull()
    expect(parseAnnotations(null)).toBeNull()
    expect(parseAnnotations("junk")).toBeNull()
    // a network without badges array is not a renderable network
    expect(parseAnnotations({ rows: ROWS, network: {} })?.network).toBeNull()
  })
})

describe("contact shape", () => {
  it("draws one cylinder per row with world coords", () => {
    const addCylinder = vi.fn()
    const addComponentFromObject = vi.fn(() => "shape-comp")
    ;(window as any).NGL = {
      Shape: function (this: any) {
        this.addCylinder = addCylinder
      },
    }
    const comp = addContactShape({ addComponentFromObject }, ROWS)
    // row 2 has no xyz → skipped
    expect(addCylinder).toHaveBeenCalledTimes(1)
    expect(addCylinder.mock.calls[0][0]).toEqual([1, 2, 3])
    expect(addCylinder.mock.calls[0][1]).toEqual([4, 5, 6])
    expect(comp).toBe("shape-comp")
  })

  it("returns null when no row has coordinates", () => {
    ;(window as any).NGL = {
      Shape: function (this: any) {
        this.addCylinder = vi.fn()
      },
    }
    const addComponentFromObject = vi.fn()
    expect(
      addContactShape({ addComponentFromObject }, [ROWS[1]]),
    ).toBeNull()
    expect(addComponentFromObject).not.toHaveBeenCalled()
  })
})

describe("itemForSele", () => {
  it("returns the first item whose component matches the sele", () => {
    const items = [{ component: "a" }, { component: "b" }]
    const countSele = (c: any, s: string) => (c === "b" && s === "271:A" ? 5 : 0)
    expect(itemForSele(items, "271:A", countSele)).toBe(items[1])
    expect(itemForSele(items, "999:Z", countSele)).toBeNull()
  })
})

describe("itypeColor", () => {
  it("maps known types and falls back to grey", () => {
    expect(itypeColor("Hydrophobic")).toBe("#69d169")
    expect(itypeColor("HBDonor")).toBe("#5fa8d3")
    expect(itypeColor("MadeUp")).toBe("#999999")
  })
})
