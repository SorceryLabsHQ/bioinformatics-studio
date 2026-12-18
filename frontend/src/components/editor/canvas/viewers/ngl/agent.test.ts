/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { nglViewerCall, nglViewerState, type NglAgentDeps } from "./agent"
import { mkItem } from "./test-helpers"
import type { ViewerItem } from "./types"

/* ── fakes ── */

interface FakeAtom { x: number; y: number; z: number; resIdx: number }

function fakeStruct(
  atoms: FakeAtom[],
  seleMap: Record<string, number[]>,
  resNames: string[]
) {
  const ap = { index: 0 }
  return {
    spatialHash: {
      eachWithin(x: number, y: number, z: number, r: number, cb: (j: number, dSq: number) => void) {
        atoms.forEach((a, j) => {
          const dSq = (a.x - x) ** 2 + (a.y - y) ** 2 + (a.z - z) ** 2
          if (dSq <= r * r) cb(j, dSq)
        })
      },
    },
    getAtomSet: (sel: { s: string }) => {
      /* minimal resolver: '@i,j' lists, 'all', bare seleMap keys, and
       * one-level 'A and B' intersection — enough for the within()
       * expansion tests */
      const resolve = (s: string): number[] => {
        if (s.includes(" and ")) {
          const [a, b] = s.split(" and ")
          const bIdx = resolve(b.trim())
          return resolve(a.trim()).filter((i) => bIdx.includes(i))
        }
        if (s.startsWith("@"))
          return s.slice(1).split(",").filter(Boolean).map(Number)
        if (s === "all") return atoms.map((_, i) => i)
        return seleMap[s] ?? []
      }
      return { toArray: () => resolve(sel.s.trim()) }
    },
    getAtomProxy: () =>
      new Proxy(ap, {
        get(t, p) {
          if (p === "index") return t.index
          if (p === "residueIndex") return atoms[t.index].resIdx
          return (atoms[t.index] as any)[p]
        },
        set(t, p, v) {
          ;(t as any)[p] = v
          return true
        },
      }),
    getResidueProxy: () => ({
      index: 0,
      qualifiedName() {
        return resNames[this.index] ?? "?"
      },
    }),
  }
}

const orientation = {
  elements: new Array(16).fill(0),
  premultiply: vi.fn(),
}

const stage = {
  makeImage: vi.fn(async () => new Blob(["PNGDATA"], { type: "image/png" })),
  autoView: vi.fn(),
  setParameters: vi.fn(),
  viewerControls: {
    getOrientation: vi.fn(() => orientation),
    orient: vi.fn(),
  },
}

let items: ViewerItem[]
let customs: { id: number; sele: string; repr: string; reprs: any[] }[]
let ann: any
let netOpenState: boolean

const deps = (over: Partial<NglAgentDeps> = {}): NglAgentDeps => ({
  meta: () => ({ viewer_id: "ngl:test", ws: "w1", title: "test viewer" }),
  stage: () => stage,
  items: () => items,
  customs: () => customs,
  interfaces: () => [],
  sceneBg: () => "theme",
  addCustom: vi.fn(() => true),
  clearCustoms: vi.fn(),
  setSpin: vi.fn(),
  setRepresentation: vi.fn(),
  setColor: vi.fn(),
  setVisible: vi.fn(),
  setSites: vi.fn(),
  setSiteCompound: vi.fn(),
  look: () => "flat" as const,
  setLook: vi.fn(),
  setSiteTypes: vi.fn(),
  setSiteSurface: vi.fn(),
  addMeasure: vi.fn(),
  clearMeasurements: vi.fn(),
  measurementCount: () => 0,
  measurements: () => [],
  annotations: () => ann,
  annotationsError: () => null,
  setRock: vi.fn(),
  rocking: () => false,
  netOpen: () => netOpenState,
  setNetOpen: (on) => { netOpenState = on },
  networkPng: vi.fn(async () => new Blob(["NETPNG"], { type: "image/png" })),
  uploadImage: vi.fn(async () => ({ path: "/uploads/ngl-snapshot.png" })),
  ...over,
})

const itemWithStruct = (name: string, key: number, structure: any): ViewerItem =>
  mkItem({
    key,
    name,
    component: { structure, autoView: vi.fn(), addRepresentation: vi.fn() },
  })

beforeEach(() => {
  vi.clearAllMocks()
  items = [mkItem()]
  customs = []
  ann = null
  netOpenState = false
  ;(window as any).NGL = {
    Selection: class {
      s: string
      error?: string
      constructor(s: string) {
        this.s = s
        // real NGL reports parse failures on `.error` — sentinel the
        // fake honours so parseSele's surfacing path is exercised
        if (s.includes("BADSEL")) this.error = "syntax error at col 1"
      }
    },
    Vector3: class {
      x: number
      y: number
      z: number
      constructor(x: number, y: number, z: number) {
        this.x = x
        this.y = y
        this.z = z
      }
      normalize() {
        const l = Math.hypot(this.x, this.y, this.z) || 1
        this.x /= l
        this.y /= l
        this.z /= l
        return this
      }
    },
    Matrix4: class {
      elements = new Array(16).fill(0)
      makeRotationAxis() {
        return this
      }
    },
  }
})

/* ── state ── */

describe("nglViewerState", () => {
  it("reports structures, highlights and the op vocabulary", () => {
    customs = [{ id: 1, sele: "10-20", repr: "spacefill", reprs: [] }]
    const s = nglViewerState(deps())
    expect(s.kind).toBe("ngl")
    expect(s.viewer_id).toBe("ngl:test")
    expect(s.ws).toBe("w1")
    expect(s.ready).toBe(true)
    expect(s.ops).toContain("snapshot")
    const structs = s.structures as any[]
    expect(structs[0]).toMatchObject({ name: "alpha.pdb", representation: "cartoon" })
    expect((s.highlights as any[])[0].sele).toBe("10-20")
    expect(s.orientation).toEqual(orientation.elements)
  })

  it("is safe before the stage exists", () => {
    const s = nglViewerState(deps({ stage: () => null }))
    expect(s.ready).toBe(false)
    expect(s.orientation).toBeNull()
  })
})

/* ── snapshot ── */

describe("snapshot", () => {
  it("stores the frame as an artifact — never inlines pixels", async () => {
    const uploadImage = vi.fn(async () => ({ path: "/up/a.png" }))
    const r = (await nglViewerCall(deps({ uploadImage }), "snapshot", {})) as any
    expect(stage.makeImage).toHaveBeenCalledWith(
      expect.objectContaining({ factor: 1, antialias: true, trim: true })
    )
    expect(uploadImage).toHaveBeenCalled()
    expect(r.image.path).toBe("/up/a.png")
    expect(r.image.what).toBe("scene")
    expect(r.image.bytes).toBeGreaterThan(0)
    expect(r.image.caption).toContain("test viewer")
    expect(r.data_url).toBeUndefined()
  })

  it("captures the 2D ligand network as its own artifact", async () => {
    const uploadImage = vi.fn(async () => ({ path: "/up/net.png" }))
    const r = (await nglViewerCall(
      deps({ uploadImage }), "snapshot", { what: "network" })) as any
    expect(stage.makeImage).not.toHaveBeenCalled()
    expect(r.image.path).toBe("/up/net.png")
    expect(r.image.what).toBe("network")
  })

  it("honours factor/trim/transparent overrides", async () => {
    await nglViewerCall(deps(), "snapshot", { factor: 2, trim: false, transparent: true })
    expect(stage.makeImage).toHaveBeenCalledWith(
      expect.objectContaining({ factor: 2, trim: false, transparent: true })
    )
  })

  it("rejects while the stage is not ready", async () => {
    await expect(nglViewerCall(deps({ stage: () => null }), "snapshot", {})).rejects.toThrow(
      /not ready/
    )
  })
})

/* ── camera ── */

describe("rotate / spin / zoom", () => {
  it("rotate premultiplies the camera orientation and returns it", async () => {
    const r = (await nglViewerCall(deps(), "rotate", { axis: "x", degrees: 45 })) as any
    expect(orientation.premultiply).toHaveBeenCalled()
    expect(stage.viewerControls.orient).toHaveBeenCalled()
    expect(r.axis).toEqual([1, 0, 0])
    expect(r.degrees).toBe(45)
    expect(r.orientation).toEqual(orientation.elements)
  })

  it("rotate defaults to 30° around Y", async () => {
    const r = (await nglViewerCall(deps(), "rotate", {})) as any
    expect(r.axis).toEqual([0, 1, 0])
    expect(r.degrees).toBe(30)
  })

  it("rotate rejects when the camera controls are missing", async () => {
    await expect(
      nglViewerCall(deps({ stage: () => ({ ...stage, viewerControls: undefined }) }), "rotate", {})
    ).rejects.toThrow(/camera controls/)
  })

  it("spin delegates to the viewer's spin control", async () => {
    const setSpin = vi.fn()
    await nglViewerCall(deps({ setSpin }), "spin", { on: true })
    expect(setSpin).toHaveBeenCalledWith(true)
    const r = (await nglViewerCall(deps({ setSpin }), "spin", { on: false })) as any
    expect(r.on).toBe(false)
  })

  it("zoom with a sele focuses the stage; with a key, the structure", async () => {
    await nglViewerCall(deps(), "zoom", { sele: "10-20" })
    expect(stage.autoView).toHaveBeenCalledWith("10-20")
    const it2 = mkItem({ key: 9 })
    items = [mkItem(), it2]
    await nglViewerCall(deps(), "zoom", { key: 9, sele: ":A" })
    expect(it2.component.autoView).toHaveBeenCalledWith(":A")
    await expect(nglViewerCall(deps(), "zoom", { key: 99 })).rejects.toThrow(/no structure/)
  })

  it("center/recenter/focus are zoom aliases — models say 'center'", async () => {
    for (const op of ["center", "recenter", "focus"]) {
      stage.autoView.mockClear()
      const r = (await nglViewerCall(deps(), op, { sele: "ligand" })) as any
      expect(stage.autoView).toHaveBeenCalledWith("ligand")
      expect(r.zoomed).toBe(true)
    }
    // advertised so the model discovers it via action=state
    const state = nglViewerState(deps())
    expect(state.ops).toContain("center")
  })
})

/* ── selections ── */

describe("highlight / clear_highlights", () => {
  it("highlight applies the viewer's custom-selection path", async () => {
    const addCustom = vi.fn(() => true)
    const r = (await nglViewerCall(deps({ addCustom }), "highlight", { sele: "10-20:A" })) as any
    expect(addCustom).toHaveBeenCalledWith("10-20:A", "spacefill")
    expect(r.applied).toBe(true)
  })

  it("honours repr and rejects empty/invalid selections", async () => {
    const addCustom = vi.fn(() => true)
    await nglViewerCall(deps({ addCustom }), "highlight", { sele: "ligand", repr: "ball+stick" })
    expect(addCustom).toHaveBeenCalledWith("ligand", "ball+stick")
    await expect(nglViewerCall(deps(), "highlight", {})).rejects.toThrow(/needs \{sele\}/)
    await expect(
      nglViewerCall(deps({ addCustom: () => false }), "highlight", { sele: "bogus" })
    ).rejects.toThrow(/matched no atoms.*site/)
  })

  it("clear_highlights empties the list", async () => {
    const clearCustoms = vi.fn()
    const r = (await nglViewerCall(deps({ clearCustoms }), "clear_highlights", {})) as any
    expect(clearCustoms).toHaveBeenCalled()
    expect(r.cleared).toBe(true)
  })
})

/* ── sele plumbing: translate / parse / probe ── */

const pocketStruct = () =>
  fakeStruct(
    [
      { x: 0, y: 0, z: 0, resIdx: 0 },
      { x: 1, y: 0, z: 0, resIdx: 0 },
      { x: 5, y: 0, z: 0, resIdx: 1 },
      { x: 50, y: 0, z: 0, resIdx: 2 },
    ],
    { ligand: [0, 1], "10-11:A": [2, 3], ":A": [0, 1, 2, 3], ".CA": [] },
    ["LIG1:A", "PHE10:A", "TYR11:A"]
  )

describe("select", () => {
  it("dry-runs a sele — counts + residue samples per structure", async () => {
    items = [itemWithStruct("complex.pdb", 1, pocketStruct())]
    const r = (await nglViewerCall(deps(), "select", { sele: "ligand" })) as any
    expect(r.matched).toBe(true)
    expect(r.atoms).toBe(2)
    expect(r.sele).toBe("ligand")
    expect(r.per_structure[0]).toMatchObject({
      structure: "complex.pdb", atoms: 2, residues: 1,
      chains: ["A"], sample: ["LIG1:A"],
    })
    // reads carry no `changed`
    expect(r.changed).toBeUndefined()
  })

  it("count_atoms is the same probe under the word models guess", async () => {
    items = [itemWithStruct("complex.pdb", 1, pocketStruct())]
    const r = (await nglViewerCall(deps(), "count_atoms", { sele: "ligand" })) as any
    expect(r.matched).toBe(true)
    expect(r.atoms).toBe(2)
  })

  it("an empty match answers with data + a chains/compounds hint, not an error", async () => {
    const it = itemWithStruct("complex.pdb", 1, pocketStruct())
    it.compounds = [{ label: "ATP", sele: "ATP" }]
    items = [it]
    const r = (await nglViewerCall(deps(), "select", { sele: ":Z" })) as any
    expect(r.matched).toBe(false)
    expect(r.atoms).toBe(0)
    expect(r.hint).toMatch(/chains A/)
    expect(r.hint).toMatch(/compounds ATP/)
  })

  it("rejects a missing sele with examples", async () => {
    await expect(nglViewerCall(deps(), "select", {}))
      .rejects.toThrow(/needs \{sele\}.*10-20:A/)
  })

  it("scopes to {key}/{name} like the other item ops", async () => {
    items = [
      itemWithStruct("a.pdb", 1, pocketStruct()),
      itemWithStruct("b.pdb", 2, pocketStruct()),
    ]
    const r = (await nglViewerCall(deps(), "select", { key: 2, sele: "ligand" })) as any
    expect(r.per_structure).toHaveLength(1)
    expect(r.per_structure[0].structure).toBe("b.pdb")
  })
})

describe("sele dialect translation", () => {
  it("rewrites PyMOL/VMD spellings and echoes translated_from", async () => {
    const addCustom = vi.fn(() => true)
    const r = (await nglViewerCall(
      deps({ addCustom }), "highlight",
      { sele: "resi 10-11 and chain A" })) as any
    expect(addCustom).toHaveBeenCalledWith("10-11 and :A", "spacefill")
    expect(r.sele).toBe("10-11 and :A")
    expect(r.translated_from).toBe("resi 10-11 and chain A")
  })

  it("handles the common forms: resid/resn/name/element/hetatm/segid", async () => {
    const cases: [string, string][] = [
      ["resid 45", "45"],
      ["residues 45 - 60", "45-60"],
      ["resn ATP", "ATP"],
      ["name CA", ".CA"],
      ["element C", "_C"],
      ["hetatm and not water", "hetero and not water"],
      ["segid B", ":B"],
    ]
    for (const [input, want] of cases) {
      const r = (await nglViewerCall(deps(), "select", { sele: input })) as any
      expect(r.sele, input).toBe(want)
      expect(r.translated_from, input).toBe(input)
    }
  })

  it("leaves canonical NGL alone — no translated_from", async () => {
    items = [itemWithStruct("complex.pdb", 1, pocketStruct())]
    const r = (await nglViewerCall(deps(), "select", { sele: "10-11:A" })) as any
    expect(r.sele).toBe("10-11:A")
    expect(r.translated_from).toBeUndefined()
  })

  it("surfaces the parser's real error instead of 'matched no atoms'", async () => {
    await expect(nglViewerCall(deps(), "select", { sele: "BADSEL" }))
      .rejects.toThrow(/invalid selection "BADSEL" — syntax error at col 1.*10-20:A/)
    await expect(nglViewerCall(deps(), "highlight", { sele: "BADSEL" }))
      .rejects.toThrow(/invalid selection/)
  })

  it("zoom + contacts route their sele through the translator too", async () => {
    await nglViewerCall(deps(), "zoom", { sele: "chain B" })
    expect(stage.autoView).toHaveBeenCalledWith(":B")
    items = [itemWithStruct("a.pdb", 1, pocketStruct())]
    const r = (await nglViewerCall(
      deps(), "contacts", { a: "resn ATP", b: "polymer" })) as any
    // translated to bare 'ATP' — seleMap has no ATP hit, polymer does;
    // zero contacts, but the op ran rather than throwing
    expect(r.count).toBe(0)
    await expect(
      nglViewerCall(deps(), "contacts", { a: "BADSEL" })
    ).rejects.toThrow(/invalid selection/)
  })
})

describe("highlight feedback", () => {
  it("reports what the sele actually hit — atoms/residues/sample", async () => {
    items = [itemWithStruct("complex.pdb", 1, pocketStruct())]
    const addCustom = vi.fn(() => true)
    const r = (await nglViewerCall(
      deps({ addCustom }), "highlight", { sele: "ligand" })) as any
    expect(r.applied).toBe(true)
    expect(r.atoms).toBe(2)
    expect(r.residues).toBe(1)
    expect(r.sample).toContain("LIG1:A")
  })

  it("warns on a huge match — 'show only' is isolate, not highlight", async () => {
    const s = fakeStruct(
      [{ x: 0, y: 0, z: 0, resIdx: 0 }],
      { protein: Array.from({ length: 2000 }, (_, i) => i) },
      ["ALA1:A"])
    items = [itemWithStruct("big.pdb", 1, s)]
    const r = (await nglViewerCall(deps(), "highlight", { sele: "protein" })) as any
    expect(r.atoms).toBe(2000)
    expect(r.warnings[0]).toMatch(/isolate\{sele\}/)
  })

  it("no-match errors carry the selectable reality", async () => {
    const it = itemWithStruct("complex.pdb", 1, pocketStruct())
    it.compounds = [{ label: "ATP", sele: "ATP" }]
    items = [it]
    await expect(
      nglViewerCall(deps({ addCustom: () => false }), "highlight", { sele: "polymer" })
    ).rejects.toThrow(/matched no atoms.*chains A.*compounds ATP.*'select'/)
  })
})

/* ── within() — resolved on the structure, not the parser ── */

describe("within resolution", () => {
  /* pocketStruct: ligand atoms 0,1 at x=0,1 — polymer atom 2 at x=5
   * (4-5 Å from ligand), atom 3 far away at x=50 */
  it("select expands 'within 5 of ligand' to @atom indices", async () => {
    items = [itemWithStruct("complex.pdb", 1, pocketStruct())]
    const r = (await nglViewerCall(
      deps(), "select", { sele: "within 5 of ligand" })) as any
    expect(r.matched).toBe(true)
    expect(r.sele).toMatch(/^@/)
    expect(r.atoms).toBe(3)          // ligand atoms + the near residue
    expect(r.resolved_on).toBe("complex.pdb")
    expect(r.per_structure[0].sample).toContain("PHE10:A")
  })

  it("accepts the paren form and composes with boolean ops", async () => {
    const s = fakeStruct(
      [
        { x: 0, y: 0, z: 0, resIdx: 0 },
        { x: 2, y: 0, z: 0, resIdx: 1 },
        { x: 40, y: 0, z: 0, resIdx: 2 },
      ],
      { ligand: [0], ":A": [0, 1, 2], ":B": [] },
      ["LIG1:A", "PHE10:A", "TYR11:B"])
    items = [itemWithStruct("c.pdb", 1, s)]
    const r = (await nglViewerCall(
      deps(), "select",
      { sele: "within(4, ligand) and :A" })) as any
    // '@0,1 and :A' — still :A atoms, excludes nothing here
    expect(r.sele).toMatch(/^@0,1 and :A$/)
    expect(r.atoms).toBe(2)
  })

  it("highlight + isolate take within seles too", async () => {
    items = [itemWithStruct("complex.pdb", 1, pocketStruct())]
    const addCustom = vi.fn(() => true)
    await nglViewerCall(deps({ addCustom }), "highlight",
      { sele: "within 5 of ligand" })
    expect(addCustom).toHaveBeenCalledWith("@0,1,2", "spacefill")

    const setFilterSele = vi.fn()
    await nglViewerCall(deps({ setFilterSele }), "isolate",
      { sele: "within(5, ligand)" })
    expect(setFilterSele).toHaveBeenCalledWith(items[0], "@0,1,2")
  })

  it("needs a structure — contacts stays a whole-pair scan", async () => {
    items = [mkItem()]   // no structure behind it
    await expect(
      nglViewerCall(deps(), "select", { sele: "within 5 of ligand" })
    ).rejects.toThrow(/within.*one structure|resolves against/)
    items = [itemWithStruct("a.pdb", 1, pocketStruct())]
    await expect(
      nglViewerCall(deps(), "contacts", { a: "within 5 of ligand" })
    ).rejects.toThrow(/structure-local/)
  })
})

/* ── isolate / hide / show_all ── */

describe("isolate / hide / show_all", () => {
  it("isolate filters the main repr and reports what remains", async () => {
    items = [itemWithStruct("complex.pdb", 1, pocketStruct())]
    const setFilterSele = vi.fn()
    const r = (await nglViewerCall(
      deps({ setFilterSele }), "isolate", { sele: "ligand" })) as any
    expect(setFilterSele).toHaveBeenCalledWith(items[0], "ligand")
    expect(r.isolated).toBe("ligand")
    expect(r.atoms).toBe(2)
    expect(r.sample).toContain("LIG1:A")
  })

  it("hide negates the filter; show_all clears it on every structure", async () => {
    const setFilterSele = vi.fn()
    items = [mkItem({ key: 1 }), mkItem({ key: 2, name: "b.pdb" })]
    await nglViewerCall(deps({ setFilterSele }), "hide",
      { sele: "water", key: 2 })
    expect(setFilterSele).toHaveBeenCalledWith(items[1], "not (water)")
    setFilterSele.mockClear()
    const r = (await nglViewerCall(
      deps({ setFilterSele }), "show_all", {})) as any
    expect(setFilterSele).toHaveBeenCalledTimes(2)
    expect(setFilterSele).toHaveBeenCalledWith(items[0], "")
    expect(r.cleared).toBe(2)
  })

  it("filter/unisolate are the spellings models guess", async () => {
    const setFilterSele = vi.fn()
    items = [itemWithStruct("c.pdb", 1, pocketStruct())]
    await nglViewerCall(deps({ setFilterSele }), "filter", { sele: ":A" })
    expect(setFilterSele).toHaveBeenCalledWith(items[0], ":A")
    await nglViewerCall(deps({ setFilterSele }), "unisolate", {})
    expect(setFilterSele).toHaveBeenCalledWith(items[0], "")
  })

  it("viewers without the filter dep NACK cleanly", async () => {
    items = [itemWithStruct("c.pdb", 1, pocketStruct())]
    await expect(nglViewerCall(deps(), "isolate", { sele: "ligand" }))
      .rejects.toThrow(/unsupported/)
    await expect(nglViewerCall(deps(), "show_all", {}))
      .rejects.toThrow(/unsupported/)
  })
})

/* ── op aliases models conflate ── */

describe("op aliases", () => {
  it("op 'state' returns the viewer state blob, not an unknown-op error", async () => {
    const r = (await nglViewerCall(deps(), "state", {})) as any
    expect(r.kind).toBe("ngl")
    expect(r.structures[0]).toMatchObject({ name: "alpha.pdb" })
    const s2 = (await nglViewerCall(deps(), "status", {})) as any
    expect(s2.kind).toBe("ngl")
  })
})

/* ── contacts / export ── */

const structA = () =>
  fakeStruct(
    [
      { x: 0, y: 0, z: 0, resIdx: 0 },
      { x: 100, y: 0, z: 0, resIdx: 1 },
    ],
    { polymer: [0, 1], ligand: [] },
    ["ALA1:A", "GLY2:A"]
  )
const structB = () =>
  fakeStruct([{ x: 2, y: 0, z: 0, resIdx: 0 }], { polymer: [0], ligand: [0] }, ["HIS5:B"])

describe("contacts", () => {
  it("default run finds the polymer↔polymer interface across structures", async () => {
    items = [itemWithStruct("a.pdb", 1, structA()), itemWithStruct("b.pdb", 2, structB())]
    const r = (await nglViewerCall(deps(), "contacts", {})) as any
    expect(r.count).toBe(1)
    expect(r.rows[0]).toMatchObject({ a: "a.pdb", b: "b.pdb", min_dist_angstrom: 2 })
    expect(r.rows[0].a_residues).toContain("ALA1:A")
    expect(r.csv).toContain("side_a,side_b")
    expect(r.csv).toContain('"a.pdb","b.pdb"')
  })

  it("custom a/b selections sweep intra-structure pairs", async () => {
    // ligand at origin touching polymer residue at 3 Å — classic pocket query
    const s = fakeStruct(
      [
        { x: 0, y: 0, z: 0, resIdx: 0 },
        { x: 3, y: 0, z: 0, resIdx: 1 },
        { x: 60, y: 0, z: 0, resIdx: 2 },
      ],
      { ligand: [0], polymer: [1, 2] },
      ["LIG9:A", "PHE10:A", "TYR11:A"]
    )
    items = [itemWithStruct("complex.pdb", 1, s)]
    const r = (await nglViewerCall(deps(), "contacts", { a: "ligand", b: "polymer" })) as any
    expect(r.count).toBe(1)
    expect(r.rows[0].min_dist_angstrom).toBe(3)
    expect(r.rows[0].b_residues).toContain("PHE10:A")
  })

  it("returns an empty result when nothing is close", async () => {
    items = [itemWithStruct("a.pdb", 1, structA())]
    const r = (await nglViewerCall(deps(), "contacts", {})) as any
    expect(r.count).toBe(0)
    expect(r.rows).toEqual([])
  })
})

describe("export", () => {
  it("returns contacts CSV text with a filename — no download", async () => {
    items = [itemWithStruct("a.pdb", 1, structA()), itemWithStruct("b.pdb", 2, structB())]
    const r = (await nglViewerCall(deps(), "export", { what: "contacts" })) as any
    expect(r.filename).toBe("ngl-contacts.csv")
    expect(r.mime).toBe("text/csv")
    expect(r.csv.split("\n")[0]).toContain("min_dist_angstrom")
  })

  it("export interfaces uses computed hits or a fresh enumeration", async () => {
    const fresh = (await nglViewerCall(deps(), "export", { what: "interfaces" })) as any
    expect(fresh.filename).toBe("ngl-interfaces.csv")
    expect(fresh.csv).toContain("side_a")
  })
})

it("unknown ops are rejected with the op list", async () => {
  await expect(nglViewerCall(deps(), "frobnicate", {})).rejects.toThrow(/unknown op.*snapshot/)
})

/* ── hardening: normalize, suggestions, contract ── */

describe("arg normalization", () => {
  it("coerces string bools/numbers the way small models send them", async () => {
    const setSpin = vi.fn()
    await nglViewerCall(deps({ setSpin }), "spin", { on: "false" })
    expect(setSpin).toHaveBeenCalledWith(false)

    const setVisible = vi.fn()
    items = [mkItem({ key: 1 }), mkItem({ key: 2, name: "b.pdb" })]
    await nglViewerCall(
      deps({ setVisible }), "set_visible", { key: "2", visible: "off" })
    expect(setVisible).toHaveBeenCalledWith(items[1], false)
  })

  it("splits a comma-joined types string into a list", async () => {
    const setSiteTypes = vi.fn()
    items = [mkItem({ key: 1 })]
    await nglViewerCall(
      deps({ setSiteTypes }), "site",
      { types: "hydrophobic, halogenBond" })
    expect(setSiteTypes).toHaveBeenCalledWith(
      items[0], ["hydrophobic", "halogenBond"])
  })
})

describe("did-you-mean", () => {
  it("suggests the closest op on a typo", async () => {
    await expect(nglViewerCall(deps(), "snapshott", {}))
      .rejects.toThrow(/did you mean "snapshot"/)
  })

  it("suggests on repr/scheme/look/kind and matches case-insensitively", async () => {
    await expect(nglViewerCall(deps(), "set_repr", { repr: "carton" }))
      .rejects.toThrow(/did you mean "cartoon"/)
    await expect(nglViewerCall(deps(), "set_color", { scheme: "hydrophobic" }))
      .rejects.toThrow(/did you mean "hydrophobicity"/)
    await expect(nglViewerCall(deps(), "set_look", { look: "studi" }))
      .rejects.toThrow(/did you mean "studio"/)
    items = [itemWithStruct("a.pdb", 1, fakeStruct(
      [{ x: 0, y: 0, z: 0, resIdx: 0 }, { x: 1, y: 0, z: 0, resIdx: 0 }],
      { ligand: [0], polymer: [1] }, ["LIG1:A", "ALA2:A"]))]
    await expect(nglViewerCall(deps(), "measure", { kind: "angl", atoms: [0, 1] }))
      .rejects.toThrow(/did you mean "angle"/)

    // case-insensitive spellings land on the canonical name
    const setRepresentation = vi.fn()
    items = [mkItem({ key: 1 })]
    await nglViewerCall(deps({ setRepresentation }), "set_repr", { repr: "Cartoon" })
    expect(setRepresentation).toHaveBeenCalledWith(items[0], "cartoon")
    const setLook = vi.fn()
    await nglViewerCall(deps({ setLook }), "set_look", { look: "STUDIO" })
    expect(setLook).toHaveBeenCalledWith("studio")
  })

  it("names the loaded structures and closest match on a bad name", async () => {
    items = [mkItem({ key: 1, name: "alpha.pdb" })]
    await expect(
      nglViewerCall(deps(), "set_visible", { name: "alfa.pdb", on: false })
    ).rejects.toThrow(/did you mean "alpha\.pdb"/)
  })
})

describe("result contract", () => {
  it("writes carry did + changed; reads carry did without changed", async () => {
    const w = (await nglViewerCall(deps(), "spin", { on: true })) as any
    expect(w.did).toBe("spin true")
    // an op's own `changed` beats the generic op-name default
    expect(w.changed).toEqual(["camera"])
    const r = (await nglViewerCall(deps(), "snapshot", {})) as any
    expect(r.did).toBe("snapshot")
    expect(r.changed).toBeUndefined()
    expect(r.image.path).toBe("/uploads/ngl-snapshot.png")
  })

  it("site reports dropped types as warnings, not silence", async () => {
    const setSiteTypes = vi.fn()
    items = [mkItem({ key: 1 })]
    const r = (await nglViewerCall(
      deps({ setSiteTypes }), "site",
      { types: ["hydrophobic", "hydrogenBnd"] })) as any
    expect(setSiteTypes).toHaveBeenCalledWith(items[0], ["hydrophobic"])
    expect(r.warnings[0]).toMatch(/hydrogenBnd.*did you mean "hydrogenBond"/)
  })

  it("state advertises which ops are pure reads", async () => {
    const s = nglViewerState(deps())
    expect(s.read_ops).toEqual(
      ["snapshot", "contacts", "interactions", "network", "describe",
        "export", "select", "count_atoms"])
    for (const o of s.read_ops as string[]) expect(s.ops).toContain(o)
  })
})

/* ── scene edits ── */

describe("set_repr / set_color / set_visible / site", () => {
  it("set_repr hits every structure without a key, one with", async () => {
    const setRepresentation = vi.fn()
    const a = mkItem({ key: 1 }), b = mkItem({ key: 2, name: "b.pdb" })
    items = [a, b]
    let r = (await nglViewerCall(deps({ setRepresentation }), "set_repr", { repr: "licorice" })) as any
    expect(setRepresentation).toHaveBeenCalledTimes(2)
    expect(r.applied_to).toEqual([1, 2])
    setRepresentation.mockClear()
    r = (await nglViewerCall(deps({ setRepresentation }), "set_repr", { repr: "surface", key: 2 })) as any
    expect(setRepresentation).toHaveBeenCalledTimes(1)
    expect(setRepresentation).toHaveBeenCalledWith(b, "surface")
    expect(r.applied_to).toEqual([2])
  })

  it("set_repr rejects a missing repr and a missing structure", async () => {
    await expect(nglViewerCall(deps(), "set_repr", {})).rejects.toThrow(/needs \{repr\}/)
    await expect(nglViewerCall(deps(), "set_repr", { repr: "cartoon", key: 99 })).rejects.toThrow(/no structure/)
    await expect(nglViewerCall(deps(), "set_repr", { repr: "cartoon", name: "ghost.pdb" })).rejects.toThrow(/alpha\.pdb/)
  })

  it("set_color applies the scheme to the named structure", async () => {
    const setColor = vi.fn()
    const a = mkItem({ key: 1, name: "a.pdb" }), b = mkItem({ key: 2, name: "b.pdb" })
    items = [a, b]
    const r = (await nglViewerCall(deps({ setColor }), "set_color", { scheme: "hydrophobicity", name: "b.pdb" })) as any
    expect(setColor).toHaveBeenCalledWith(b, "hydrophobicity")
    expect(r.applied_to).toEqual([2])
  })

  it("set_visible hides and shows a structure by key or name", async () => {
    const setVisible = vi.fn()
    const b = mkItem({ key: 2, name: "b.pdb" })
    items = [mkItem({ key: 1 }), b]
    let r = (await nglViewerCall(deps({ setVisible }), "set_visible", { name: "b.pdb", on: false })) as any
    expect(setVisible).toHaveBeenCalledWith(b, false)
    expect(r).toMatchObject({ key: 2, visible: false })
    r = (await nglViewerCall(deps({ setVisible }), "set_visible", { key: 1 })) as any
    expect(r.visible).toBe(true)
  })

  it("set_visible takes {visible} as an alias of {on}", async () => {
    const setVisible = vi.fn()
    const b = mkItem({ key: 2, name: "b.pdb" })
    items = [mkItem({ key: 1 }), b]
    const r = (await nglViewerCall(
      deps({ setVisible }), "set_visible", { key: 2, visible: false })) as any
    expect(setVisible).toHaveBeenCalledWith(b, false)
    expect(r.visible).toBe(false)
  })

  it("per-structure ops reject {sele} instead of silently ignoring it", async () => {
    // the transcript bug: set_visible{sele:'protein', visible:false}
    // reported visible:true while doing nothing the model asked
    await expect(
      nglViewerCall(deps(), "set_visible", { sele: "protein", visible: false })
    ).rejects.toThrow(/per-structure/)
    await expect(
      nglViewerCall(deps(), "set_repr", { sele: "ligand", repr: "surface" })
    ).rejects.toThrow(/per-structure/)
    await expect(
      nglViewerCall(deps(), "set_color", { sele: "pocket", color: "red" })
    ).rejects.toThrow(/per-structure/)
  })

  it("set_color takes {color} as an alias of {scheme}", async () => {
    const setColor = vi.fn()
    const b = mkItem({ key: 2, name: "b.pdb" })
    items = [mkItem({ key: 1 }), b]
    const r = (await nglViewerCall(
      deps({ setColor }), "set_color", { color: "chainid", key: 2 })) as any
    expect(setColor).toHaveBeenCalledWith(b, "chainid")
    expect(r.scheme).toBe("chainid")
  })

  it("site toggles the binding-site view and can retarget the ligand", async () => {
    /* setSites mirrors toggleSites: flips the flag only when the pocket
     * build succeeded — the op reads it back to report honestly */
    const setSites = vi.fn((it: any, on: boolean) => { it.sitesOn = on })
    const setSiteCompound = vi.fn()
    const it1 = mkItem({ key: 1 })
    items = [it1]
    const r = (await nglViewerCall(
      deps({ setSites, setSiteCompound }),
      "site",
      { on: true, compound: "300 and ligand" }
    )) as any
    expect(setSiteCompound).toHaveBeenCalledWith(it1, "300 and ligand")
    expect(setSites).toHaveBeenCalledWith(it1, true)
    expect(r).toMatchObject({ sites: true, compound: "300 and ligand" })
  })
})

describe("measure", () => {
  const pocket = () =>
    fakeStruct(
      [
        { x: 0, y: 0, z: 0, resIdx: 0 },
        { x: 3, y: 0, z: 0, resIdx: 0 },
        { x: 0, y: 4, z: 0, resIdx: 1 },
      ],
      { ligand: [0], polymer: [1, 2] },
      ["LIG9:A", "PHE10:A"]
    )

  it("adds distance representations and returns the measured distances", async () => {
    const addMeasure = vi.fn()
    const it1 = itemWithStruct("a.pdb", 1, pocket())
    items = [it1]
    const r = (await nglViewerCall(deps({ addMeasure }), "measure", { pairs: [[0, 1], [0, 2]] })) as any
    expect(addMeasure).toHaveBeenCalledWith(it1, "distance", [[0, 1], [0, 2]])
    expect(r.structure).toBe("a.pdb")
    expect(r.count).toBe(2)
    expect(r.distances).toEqual([
      { a: 0, b: 1, dist_angstrom: 3 },
      { a: 0, b: 2, dist_angstrom: 4 },
    ])
  })

  it("resolves {a,b} selection strings to atom indices", async () => {
    const addMeasure = vi.fn()
    const it1 = itemWithStruct("a.pdb", 1, pocket())
    items = [it1]
    const r = (await nglViewerCall(deps({ addMeasure }), "measure", { a: "ligand", b: "polymer" })) as any
    expect(addMeasure).toHaveBeenCalledWith(it1, "distance", [[0, 1]])
    expect(r.distances[0].dist_angstrom).toBe(3)
  })

  it("atoms:[i,j,k] infers an angle and returns degrees", async () => {
    const addMeasure = vi.fn()
    const it1 = itemWithStruct("a.pdb", 1, pocket())
    items = [it1]
    const r = (await nglViewerCall(deps({ addMeasure }), "measure", { atoms: [1, 0, 2] })) as any
    expect(addMeasure).toHaveBeenCalledWith(it1, "angle", [[1, 0, 2]])
    // (3,0,0)–(0,0,0)–(0,4,0) is a right angle at atom 0
    expect(r.kind).toBe("angle")
    expect(r.measurements[0]).toMatchObject({ atoms: [1, 0, 2], unit: "°" })
    expect(r.measurements[0].value).toBeCloseTo(90)
  })

  it("atoms:[[…],[…]] makes several measurements of one kind", async () => {
    const addMeasure = vi.fn()
    const it1 = itemWithStruct("a.pdb", 1, pocket())
    items = [it1]
    const r = (await nglViewerCall(
      deps({ addMeasure }), "measure",
      { kind: "dihedral", atoms: [[0, 1, 2, 0], [1, 0, 2, 1]] }
    )) as any
    expect(addMeasure).toHaveBeenCalledWith(it1, "dihedral", [[0, 1, 2, 0], [1, 0, 2, 1]])
    expect(r.count).toBe(2)
  })

  it("rejects a kind/arity mismatch and a bad kind name", async () => {
    items = [itemWithStruct("a.pdb", 1, pocket())]
    await expect(
      nglViewerCall(deps(), "measure", { kind: "angle", atoms: [0, 1] })
    ).rejects.toThrow(/angle needs 3 atoms/)
    await expect(
      nglViewerCall(deps(), "measure", { kind: "torsion", atoms: [0, 1, 2] })
    ).rejects.toThrow(/kind.*options/)
    await expect(
      nglViewerCall(deps(), "measure", { atoms: [[0, 1], "x"] })
    ).rejects.toThrow(/atoms must be/)
  })

  it("validates pairs, rejects empty selections and missing args", async () => {
    items = [itemWithStruct("a.pdb", 1, pocket())]
    await expect(nglViewerCall(deps(), "measure", { pairs: [[0]] })).rejects.toThrow(/pairs must be/)
    await expect(nglViewerCall(deps(), "measure", { a: "nope", b: "polymer" })).rejects.toThrow(/matched no atoms/)
    await expect(nglViewerCall(deps(), "measure", {})).rejects.toThrow(/needs \{pairs/)
  })

  it("clear_measurements returns the count cleared", async () => {
    const clearMeasurements = vi.fn()
    const r = (await nglViewerCall(
      deps({ clearMeasurements, measurementCount: () => 3 }),
      "clear_measurements", {}
    )) as any
    expect(clearMeasurements).toHaveBeenCalled()
    expect(r.cleared).toBe(3)
  })
})

/* ── camera extras ── */

describe("rock / zoom factor / reset_view", () => {
  it("rock toggles through the component-owned setter", async () => {
    const setRock = vi.fn()
    const r = (await nglViewerCall(deps({ setRock }), "rock", { on: true })) as any
    expect(setRock).toHaveBeenCalledWith(true)
    expect(r.on).toBe(true)
    expect(r.changed).toEqual(["camera"])
  })

  it("rock reports unsupported without the dep", async () => {
    await expect(
      nglViewerCall(deps({ setRock: undefined }), "rock", {})
    ).rejects.toThrow(/unsupported/)
  })

  it("zoom {factor} dollies the camera instead of refitting", async () => {
    const zoom = vi.fn()
    const d = deps({
      stage: () => ({
        ...stage,
        viewer: { camera: { position: { z: 90 } } },
        animationControls: { zoom },
      }),
    })
    const r = (await nglViewerCall(d, "zoom", { factor: 1.5 })) as any
    expect(zoom).toHaveBeenCalledWith(60, 200)
    expect(r.factor).toBe(1.5)
  })

  it("reset_view refits the whole scene", async () => {
    const r = (await nglViewerCall(deps(), "reset_view", {})) as any
    expect(stage.autoView).toHaveBeenCalled()
    expect(r.reset).toBe(true)
  })
})

/* ── prolif context ── */

describe("interactions / network / describe", () => {
  const rows = [
    { residue: "TYR 39", type: "piStacking", sele: "39:A", distance: 3.4,
      ligand_atoms: [1], protein_atoms: [10] },
    { residue: "LEU 83", type: "hydrophobic", sele: "83:A", distance: 3.9,
      ligand_atoms: [2], protein_atoms: [20] },
    { residue: "LEU 83", type: "hydrogenBond", sele: "83:A", distance: 2.8,
      ligand_atoms: [3], protein_atoms: [21] },
  ]
  const net = {
    mol_svg: "<svg/>", mol_w: 100, mol_h: 80,
    viewBox: [0, 0, 100, 80] as [number, number, number, number],
    badges: [], links: [], rings: [],
    legend: {
      residues: [{ name: "TYR 39", color: "#fff", x: 0, y: 0, w: 10 }],
      types: [{ name: "piStacking", color: "#fff", x: 0, y: 0 }],
    },
    info: { "TYR 39": { sele: "39:A", contacts: [["piStacking", 3.4]] } },
  }

  it("interactions returns ProLIF rows with filters + summary", async () => {
    ann = { rows, network: net }
    const r = (await nglViewerCall(deps(), "interactions", {})) as any
    expect(r.count).toBe(3)
    expect(r.residues).toBe(2)
    expect(r.by_type.hydrophobic).toBe(1)
    const f = (await nglViewerCall(
      deps(), "interactions", { type: "hydrogenBond" })) as any
    expect(f.count).toBe(1)
    expect(f.rows[0].residue).toBe("LEU 83")
  })

  it("interactions notes when no fingerprint shipped", async () => {
    const r = (await nglViewerCall(deps(), "interactions", {})) as any
    expect(r.count).toBe(0)
    expect(r.note).toMatch(/no ProLIF annotation/)
  })

  it("network returns diagram data minus the mol svg", async () => {
    ann = { rows, network: net }
    const r = (await nglViewerCall(deps(), "network", {})) as any
    expect(r.residues).toEqual(["TYR 39"])
    expect(r.contacts["TYR 39"].sele).toBe("39:A")
    expect(JSON.stringify(r)).not.toContain("mol_svg")
    ann = null
    const empty = (await nglViewerCall(deps(), "network", {})) as any
    expect(empty.note).toMatch(/no 2D interaction diagram/)
  })

  it("describe summarizes scene + fingerprint for text models", async () => {
    ann = { rows, network: net }
    const r = (await nglViewerCall(deps(), "describe", {})) as any
    expect(r.title).toBe("test viewer")
    expect(r.interactions.rows).toBe(3)
    expect(r.interactions.residues).toEqual(["TYR 39", "LEU 83"])
    expect(r.interactions.network_diagram).toBe(true)
  })

  it("panel opens the 2D diagram only when it exists", async () => {
    ann = { rows, network: net }
    const r = (await nglViewerCall(deps(), "panel", { open: "network" })) as any
    expect(netOpenState).toBe(true)
    expect(r.open).toBe(true)
    await expect(
      nglViewerCall(deps({ annotations: () => null }), "panel",
        { open: "network" })
    ).rejects.toThrow(/no 2D interaction diagram/)
  })
})

/* ── batch ── */

describe("batch", () => {
  it("runs ops in order and reports each result", async () => {
    const r = (await nglViewerCall(deps(), "batch", {
      ops: [
        { op: "rotate", args: { degrees: 90 } },
        { op: "spin", args: { on: true } },
      ],
    })) as any
    expect(r.ran).toBe(2)
    expect(r.results[0].op).toBe("rotate")
    expect(r.results[1].on).toBe(true)
  })

  it("a trailing snapshot rides the same reply as an artifact", async () => {
    const r = (await nglViewerCall(deps(), "batch", {
      ops: [{ op: "reset_view" }],
      snapshot: true,
    })) as any
    const last = r.results.at(-1)
    expect(last.op).toBe("snapshot")
    expect(last.image.path).toBe("/uploads/ngl-snapshot.png")
  })

  it("stops on first error unless told otherwise", async () => {
    const r = (await nglViewerCall(deps(), "batch", {
      ops: [
        { op: "highlight", args: {} },   // throws — needs sele
        { op: "spin", args: { on: true } },
      ],
    })) as any
    expect(r.results).toHaveLength(1)
    expect(r.results[0].ok).toBe(false)
    const r2 = (await nglViewerCall(deps(), "batch", {
      ops: [
        { op: "highlight", args: {} },
        { op: "spin", args: { on: true } },
      ],
      stop_on_error: false,
    })) as any
    expect(r2.results).toHaveLength(2)
    expect(r2.ran).toBe(1)
  })

  it("can't nest batches", async () => {
    await expect(nglViewerCall(deps(), "batch", {
      ops: [{ op: "batch", args: { ops: [] } }],
    })).rejects.toThrow(/can't nest/)
  })
})
