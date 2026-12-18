/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { NGLViewer } from "./ngl-viewer"
import { studioControl } from "@/lib/studio"
import { api } from "@/lib/api"

/* Integration: the real viewer + real UI against a stubbed NGL. The
 * stub records every call, so these assert the wiring — that a click in
 * the redesigned UI reaches the right NGL operation — without WebGL. */

interface FakeRepr {
  type: string
  params: Record<string, unknown>
  setParameters: ReturnType<typeof vi.fn>
  setSelection: ReturnType<typeof vi.fn>
}

function fakeComponent(chainLen = 12) {
  const reps: FakeRepr[] = []
  const comp = {
    reps,
    structure: {
      biomolDict: { AU: {}, BU1: {} },
      eachResidue(cb: (r: unknown) => void, sele?: unknown) {
        if (sele) return // no ligands
        for (let i = 1; i <= chainLen; i++) {
          cb({
            chainname: "A",
            resno: i,
            qualifiedName: () => `GLY ${i}:A`,
            isPolymer: () => true,
            isProtein: () => true,
            getResname1: () => "G",
            atomOffset: i,
            atomCount: 1,
            resname: "GLY",
          })
        }
      },
      getAtomSetWithinSelection: () => ({ toArray: () => [], getSize: () => 0, toSeleString: () => "" }),
      getAtomSet: vi.fn((sel: { s: string }) => ({
        toArray: () => (sel.s ? [0, 1, 2] : []),
      })),
      getAtomProxy: () => ({ index: 0, x: 0, y: 0, z: 0, residueIndex: 0 }),
    },
    parameters: { defaultAssembly: "AU" },
    addRepresentation: vi.fn((type: string, params: Record<string, unknown> = {}) => {
      const r: FakeRepr = { type, params, setParameters: vi.fn(), setSelection: vi.fn() }
      reps.push(r)
      return r
    }),
    removeRepresentation: vi.fn(),
    setVisibility: vi.fn(),
    autoView: vi.fn(),
    setDefaultAssembly: vi.fn(),
  }
  return comp
}

type FakeComp = ReturnType<typeof fakeComponent>
let comps: FakeComp[] = []
let stages: FakeStage[] = []
/* tests can swap the component factory (e.g. a structure whose
 * selections match nothing) — reset in beforeEach */
let compFactory: () => FakeComp = fakeComponent

class FakeStage {
  tooltip = document.createElement("div")
  signals = { clicked: { add: vi.fn() } }
  viewerControls = { signals: { changed: { add: vi.fn() } }, getOrientation: vi.fn(() => ({ premultiply: vi.fn() })), orient: vi.fn() }
  loadFile = vi.fn(async (_src: unknown, _opts?: unknown) => {
    const c = compFactory()
    comps.push(c)
    return c
  })
  autoView = vi.fn()
  handleResize = vi.fn()
  dispose = vi.fn()
  setParameters = vi.fn()
  removeComponent = vi.fn()
  toggleSpin = vi.fn()
  toggleRock = vi.fn()
  makeImage = vi.fn(async () => new Blob(["x"]))
  viewer = { camera: { position: { z: 90 } } }
  animationControls = { zoom: vi.fn() }
  el?: HTMLElement
  opts?: { backgroundColor?: string }
  constructor(el?: HTMLElement, opts?: { backgroundColor?: string }) {
    this.el = el
    this.opts = opts
    stages.push(this)
  }
}

const spec = {
  structures: [
    { file_url: "https://example.test/a.pdb", name: "alpha.pdb" },
    { file_url: "https://example.test/b.pdb", name: "beta.pdb" },
  ],
}

beforeEach(() => {
  comps = []
  stages = []
  compFactory = fakeComponent
  ;(window as any).NGL = {
    Stage: FakeStage,
    Selection: class { s: string; constructor(s: string) { this.s = s } },
    download: vi.fn(),
    Vector3: class {
      x: number; y: number; z: number
      constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z }
      normalize() { return this }
    },
    Matrix4: class { makeRotationAxis(_a: unknown, _r: number) { return this } },
  }
  // snapshot artifacts upload through the attachment endpoint — stub
  // the wire; the op's contract is what we're asserting
  vi.spyOn(api, "agentUpload").mockResolvedValue(
    { path: "/uploads/ngl-snap.png", name: "ngl-snapshot.png" } as never)
})

afterEach(() => {
  cleanup()
  delete (window as any).NGL
  document.documentElement.classList.remove("dark")
  document.documentElement.style.removeProperty("--background")
})

async function mountLoaded() {
  const utils = render(<NGLViewer spec={spec} height={400} />)
  await screen.findByRole("toolbar", { name: "Viewer tools" })
  return utils
}

const openPanel = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Controls panel" }))
  return screen.findByRole("complementary", { name: "Viewer controls" })
}

describe("NGLViewer — load", () => {
  it("shows a loading state, then the toolbar", async () => {
    render(<NGLViewer spec={spec} height={400} />)
    expect(screen.getByRole("status").textContent).toContain("Preparing structures (2)")
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    expect(screen.queryByText(/Preparing structures/)).toBeNull()
  })

  it("loads each structure into the stage and adds a default representation", async () => {
    await mountLoaded()
    expect(stages).toHaveLength(1)
    expect(stages[0].loadFile).toHaveBeenCalledTimes(2)
    expect(comps.map((c) => c.addRepresentation.mock.calls[0][0])).toEqual(["cartoon", "cartoon"])
    expect(stages[0].autoView).toHaveBeenCalled()
  })

  it("an empty spec shows an error instead of a blank viewer", async () => {
    render(<NGLViewer spec={{ structures: [] }} height={300} />)
    expect((await screen.findByRole("alert")).textContent).toContain("spec has no structures")
  })

  it("disposes the stage on unmount", async () => {
    const { unmount } = await mountLoaded()
    unmount()
    expect(stages[0].dispose).toHaveBeenCalledTimes(1)
  })

  it("starts with the drawer and sequence dock closed", async () => {
    await mountLoaded()
    expect(screen.queryByRole("complementary")).toBeNull()
    expect(screen.queryByRole("region", { name: /Sequence of/ })).toBeNull()
  })
})

describe("NGLViewer — toolbar wiring", () => {
  it("drawer opens and closes from the toolbar and its own close button", async () => {
    await mountLoaded()
    await openPanel()
    fireEvent.click(screen.getByRole("button", { name: "Close controls" }))
    expect(screen.queryByRole("complementary")).toBeNull()
  })

  it("reset view / spin reach the stage", async () => {
    await mountLoaded()
    fireEvent.click(screen.getByRole("button", { name: "Reset view" }))
    expect(stages[0].autoView).toHaveBeenCalledTimes(2) // load + reset
    fireEvent.click(screen.getByRole("button", { name: "Spin" }))
    expect(stages[0].toggleSpin).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "Spin" }).getAttribute("aria-pressed")).toBe("true")
  })

  it("measure mode toggles from the toolbar and the drawer stays in sync", async () => {
    await mountLoaded()
    fireEvent.click(screen.getByRole("button", { name: "Measure distances" }))
    expect(screen.getByRole("status").textContent).toContain("Measure mode")
    await openPanel()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Analyze" }), { button: 0, ctrlKey: false })
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Measure mode" }).getAttribute("aria-checked")).toBe("true"),
    )
  })

  it("sequence toggle opens the dock for the first structure", async () => {
    await mountLoaded()
    fireEvent.click(screen.getByRole("button", { name: "Sequence" }))
    const dock = await screen.findByRole("region", { name: "Sequence of alpha.pdb" })
    expect(within(dock).getAllByRole("option")).toHaveLength(12)
  })
})

describe("NGLViewer — scene tab wiring", () => {
  it("lists the loaded structures", async () => {
    await mountLoaded()
    await openPanel()
    const list = screen.getByRole("list", { name: "Structures in scene" })
    expect(within(list).getAllByRole("listitem")).toHaveLength(2)
    expect(screen.getByLabelText("2 structures")).toBeTruthy()
  })

  it("the eye button toggles NGL visibility", async () => {
    await mountLoaded()
    await openPanel()
    fireEvent.click(screen.getByRole("button", { name: "Hide alpha.pdb" }))
    expect(comps[0].setVisibility).toHaveBeenLastCalledWith(false)
    expect(screen.getByRole("button", { name: "Show alpha.pdb" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Show alpha.pdb" }))
    expect(comps[0].setVisibility).toHaveBeenLastCalledWith(true)
  })

  it("zoom reaches the component", async () => {
    await mountLoaded()
    await openPanel()
    fireEvent.click(screen.getByRole("button", { name: "Zoom to beta.pdb" }))
    expect(comps[1].autoView).toHaveBeenCalled()
  })

  it("remove from scene removes the component and the row", async () => {
    await mountLoaded()
    await openPanel()
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for alpha.pdb" }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from scene" }))
    expect(stages[0].removeComponent).toHaveBeenCalledWith(comps[0])
    await waitFor(() => expect(screen.queryByRole("button", { name: "Hide alpha.pdb" })).toBeNull())
    expect(screen.getByLabelText("1 structure").textContent).toBe("1")
  })

  it("an invalid PDB id is rejected with a message and no network call", async () => {
    await mountLoaded()
    await openPanel()
    const input = document.querySelector("#ngl-pdb-id") as HTMLInputElement
    fireEvent.change(input, { target: { value: "ZZZZ" } })
    await act(async () => {
      fireEvent.submit(input.closest("form")!)
    })
    expect((await screen.findByText(/Invalid PDB ID/)).textContent).toContain("1CRN")
    expect(stages[0].loadFile).toHaveBeenCalledTimes(2) // only the two initial loads
    expect(input.value).toBe("ZZZZ")
  })

  it("a valid PDB id fetches from RCSB, adds a row and clears the field", async () => {
    await mountLoaded()
    await openPanel()
    const input = document.querySelector("#ngl-pdb-id") as HTMLInputElement
    fireEvent.change(input, { target: { value: "1crn" } })
    await act(async () => {
      fireEvent.submit(input.closest("form")!)
    })
    await waitFor(() => expect(stages[0].loadFile).toHaveBeenCalledTimes(3))
    expect(stages[0].loadFile.mock.calls[2][0]).toBe("https://files.rcsb.org/download/1CRN.cif")
    await waitFor(() => expect(screen.getByRole("button", { name: "Hide 1CRN" })).toBeTruthy())
    expect(input.value).toBe("")
  })
})

describe("NGLViewer — style tab wiring", () => {
  const toStyle = async () => {
    await mountLoaded()
    await openPanel()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Style" }), { button: 0, ctrlKey: false })
    // highlights + clip live under the Advanced fold now
    const adv = screen.queryByRole("button", { name: "Advanced" })
    if (adv) fireEvent.click(adv)
  }

  it("a highlight is added to every structure and listed", async () => {
    await toStyle()
    const input = document.querySelector("#ngl-sele") as HTMLInputElement
    fireEvent.change(input, { target: { value: "10-30:A" } })
    fireEvent.submit(input.closest("form")!)
    for (const c of comps) {
      expect(c.addRepresentation).toHaveBeenCalledWith("ball+stick", { sele: "10-30:A" })
    }
    const list = await screen.findByRole("list", { name: "Active highlights" })
    expect(within(list).getByText("10-30:A")).toBeTruthy()
    expect(input.value).toBe("")
  })

  it("removing one highlight removes only its representations", async () => {
    await toStyle()
    const add = (v: string) => {
      const input = document.querySelector("#ngl-sele") as HTMLInputElement
      fireEvent.change(input, { target: { value: v } })
      fireEvent.submit(input.closest("form")!)
    }
    add("1-5:A")
    add("6-9:A")
    await screen.findByRole("button", { name: "Remove highlight 1-5:A" })
    fireEvent.click(screen.getByRole("button", { name: "Remove highlight 1-5:A" }))
    const removed = comps[0].removeRepresentation.mock.calls.map((c) => (c[0] as FakeRepr).params.sele)
    expect(removed).toEqual(["1-5:A"])
    expect(screen.queryByRole("button", { name: "Remove highlight 1-5:A" })).toBeNull()
    expect(screen.getByRole("button", { name: "Remove highlight 6-9:A" })).toBeTruthy()
  })

  it("a syntactically-valid sele matching zero atoms is rejected", async () => {
    await toStyle()
    comps.forEach((c) =>
      c.structure.getAtomSet.mockReturnValue({ toArray: () => [] }),
    )
    const input = document.querySelector("#ngl-sele") as HTMLInputElement
    fireEvent.change(input, { target: { value: "pocket" } })
    fireEvent.submit(input.closest("form")!)
    expect((await screen.findByText(/matched nothing or is invalid/)).textContent)
      .toContain("pocket")
    // no zero-atom repr was created (mount-time reprs still ran)
    for (const c of comps)
      expect(c.addRepresentation.mock.calls.filter((a) => a[1]?.sele === "pocket"))
        .toEqual([])
    expect(screen.queryByRole("list", { name: "Active highlights" })).toBeNull()
  })

  it("a selection NGL rejects everywhere is reported and not listed", async () => {
    await toStyle()
    comps.forEach((c) =>
      c.addRepresentation.mockImplementation(() => {
        throw new Error("bad selection")
      }),
    )
    const input = document.querySelector("#ngl-sele") as HTMLInputElement
    fireEvent.change(input, { target: { value: "((" } })
    fireEvent.submit(input.closest("form")!)
    expect((await screen.findByText(/matched nothing or is invalid/)).textContent).toContain("((")
    expect(screen.queryByRole("list", { name: "Active highlights" })).toBeNull()
    expect(input.value).toBe("((")
  })
})

describe("NGLViewer — sequence wiring", () => {
  const openDock = async () => {
    await mountLoaded()
    fireEvent.click(screen.getByRole("button", { name: "Sequence" }))
    return screen.findByRole("region", { name: "Sequence of alpha.pdb" })
  }
  const cell = (n: number) => document.querySelector(`[data-chain="A"][data-resno="${n}"]`) as HTMLElement

  it("dragging a range selects it and shows the count", async () => {
    await openDock()
    fireEvent.mouseDown(cell(2))
    fireEvent.mouseOver(cell(5))
    fireEvent.mouseUp(window)
    expect(await screen.findByText("2-5:A · 4 residues")).toBeTruthy()
  })

  it("Isolate narrows the main representation to the selection", async () => {
    await openDock()
    fireEvent.mouseDown(cell(3))
    fireEvent.mouseOver(cell(6))
    fireEvent.click(await screen.findByRole("button", { name: "Isolate" }))
    expect(comps[0].reps[0].setSelection).toHaveBeenLastCalledWith("3-6:A")
  })

  it("Hide excludes the selection; Reset restores everything", async () => {
    await openDock()
    fireEvent.mouseDown(cell(3))
    fireEvent.click(await screen.findByRole("button", { name: "Hide" }))
    expect(comps[0].reps[0].setSelection).toHaveBeenLastCalledWith("not (3:A)")
    fireEvent.click(screen.getByRole("button", { name: "Reset isolate, highlights and selection" }))
    expect(comps[0].reps[0].setSelection).toHaveBeenLastCalledWith("")
    expect(screen.getByText("Drag across residues to select")).toBeTruthy()
  })

  it("Highlight adds an amber spacefill without touching the main view", async () => {
    await openDock()
    fireEvent.mouseDown(cell(4))
    fireEvent.click(await screen.findByRole("button", { name: "Highlight" }))
    const added = comps[0].addRepresentation.mock.calls.at(-1)!
    expect(added[0]).toBe("spacefill")
    expect(added[1]).toMatchObject({ sele: "4:A", colorValue: 0xf59e0b })
  })

  it("Zoom centers on the selection", async () => {
    await openDock()
    fireEvent.mouseDown(cell(7))
    fireEvent.click(await screen.findByRole("button", { name: "Zoom" }))
    expect(comps[0].autoView).toHaveBeenLastCalledWith("7:A")
  })

  it("'Show sequence' from a row opens the dock on that structure", async () => {
    await mountLoaded()
    await openPanel()
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for beta.pdb" }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show sequence" }))
    expect(await screen.findByRole("region", { name: "Sequence of beta.pdb" })).toBeTruthy()
  })
})

describe("NGLViewer — analyze wiring", () => {
  it("find interfaces reports when nothing is within range", async () => {
    await mountLoaded()
    await openPanel()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Analyze" }), { button: 0, ctrlKey: false })
    fireEvent.click(screen.getByRole("button", { name: "Find interfaces" }))
    expect(await screen.findAllByText(/No interfaces found within 4\.5 Å/)).not.toHaveLength(0)
  })

  it("angle measure: kind select + three atom clicks draw an angle repr", async () => {
    await mountLoaded()
    fireEvent.click(screen.getByRole("button", { name: "Measure distances" }))
    await openPanel()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Analyze" }), { button: 0, ctrlKey: false })
    const kindSel = screen.getByRole("combobox", { name: "Measurement kind" })
    fireEvent.pointerDown(kindSel, { button: 0, ctrlKey: false })
    fireEvent.click(kindSel)
    fireEvent.click(await screen.findByRole("option", { name: "Angle" }))

    // feed atom picks straight into the stage's click handler
    const clicked = stages[0].signals.clicked.add.mock.calls[0][0] as (p: unknown) => void
    const pick = (i: number) => { act(() => clicked({ atom: { index: i }, component: comps[0] })) }
    pick(1)
    pick(5)
    expect(comps[0].addRepresentation.mock.calls.some((c) => c[0] === "angle")).toBe(false)
    pick(9)
    expect(comps[0].addRepresentation).toHaveBeenCalledWith(
      "angle",
      expect.objectContaining({ atomTriple: [[1, 5, 9]] })
    )
    // the measurement lands in the list and deletes on its own
    await waitFor(() => expect(screen.getByText(/atoms 1–5–9/)).toBeTruthy())
    fireEvent.click(screen.getByRole("button", { name: "Delete angle 1-5-9" }))
    await waitFor(() => expect(screen.queryByText(/atoms 1–5–9/)).toBeNull())
    expect(comps[0].removeRepresentation).toHaveBeenCalled()
  })

  it("a pick on a different structure restarts the sequence", async () => {
    await mountLoaded()
    fireEvent.click(screen.getByRole("button", { name: "Measure distances" }))
    const clicked = stages[0].signals.clicked.add.mock.calls[0][0] as (p: unknown) => void
    const pick = (comp: unknown, i: number) => { act(() => clicked({ atom: { index: i }, component: comp })) }
    pick(comps[0], 1)
    pick(comps[1], 2) // different structure — resets, not a distance
    expect(comps[0].addRepresentation.mock.calls.some((c) => c[0] === "distance")).toBe(false)
    pick(comps[1], 3)
    expect(comps[1].addRepresentation).toHaveBeenCalledWith(
      "distance",
      expect.objectContaining({ atomPair: [[2, 3]] })
    )
  })
})

describe("NGLViewer — follows the app theme (Settings → Appearance)", () => {
  const bgCalls = () =>
    stages[0].setParameters.mock.calls
      .map((c) => (c[0] as { backgroundColor?: string }).backgroundColor)
      .filter(Boolean)

  it("stage starts light in light mode and dark in dark mode", async () => {
    await mountLoaded()
    expect(stages[0].opts?.backgroundColor).toBe("#ffffff")
    cleanup()
    stages = []
    document.documentElement.classList.add("dark")
    await mountLoaded()
    expect(stages[0].opts?.backgroundColor).toBe("#0a0a0a")
  })

  it("flipping the app theme re-colours the live stage, no reload", async () => {
    await mountLoaded()
    act(() => {
      document.documentElement.classList.add("dark")
    })
    await waitFor(() => expect(bgCalls().at(-1)).toBe("#0a0a0a"))
    act(() => {
      document.documentElement.classList.remove("dark")
    })
    await waitFor(() => expect(bgCalls().at(-1)).toBe("#ffffff"))
  })

  it("the hover tooltip is skinned with theme tokens", async () => {
    await mountLoaded()
    const tip = stages[0].tooltip
    expect(tip.style.background).toContain("var(--popover)")
    expect(tip.style.color).toContain("var(--popover-foreground)")
    expect(tip.style.position).toBe("fixed") // existing behaviour preserved
  })

  it("an explicit Light scene override wins over a dark app theme", async () => {
    document.documentElement.classList.add("dark")
    await mountLoaded()
    fireEvent.pointerDown(screen.getByRole("button", { name: "More options" }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Light" }))
    await waitFor(() => expect(bgCalls().at(-1)).toBe("#ffffff"))
    // the override is the scene only — the surrounding UI stays on the app theme
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })

  it("an override holds while the theme flips; 'Match app theme' resumes following", async () => {
    await mountLoaded()
    const pick = async (name: string) => {
      fireEvent.pointerDown(screen.getByRole("button", { name: "More options" }), { button: 0, ctrlKey: false })
      fireEvent.click(await screen.findByRole("menuitemradio", { name }))
    }
    await pick("Dark")
    await waitFor(() => expect(bgCalls().at(-1)).toBe("#0a0a0a"))
    // theme flips to dark then back — an explicit Dark scene never goes light
    act(() => document.documentElement.classList.add("dark"))
    act(() => document.documentElement.classList.remove("dark"))
    await new Promise((r) => setTimeout(r, 30))
    expect(bgCalls().at(-1)).toBe("#0a0a0a")
    await pick("Match app theme")
    await waitFor(() => expect(bgCalls().at(-1)).toBe("#ffffff"))
  })
})

describe("NGLViewer — binding site", () => {
  /* a structure with a ligand + a non-empty pocket selection */
  const ligandComp = () => {
    const c = fakeComponent()
    c.structure.eachResidue = (cb: (r: unknown) => void, sele?: unknown) => {
      if (sele) {
        cb({ chainname: "A", resno: 501, qualifiedName: () => "LIG 501:A" })
        return
      }
      for (let i = 1; i <= 12; i++) {
        cb({
          chainname: "A", resno: i, qualifiedName: () => `GLY ${i}:A`,
          isPolymer: () => true, isProtein: () => true, getResname1: () => "G",
          atomOffset: i, atomCount: 1, resname: "GLY",
        })
      }
    }
    c.structure.getAtomSetWithinSelection = (() => ({
      toArray: (): number[] => [10, 11], getSize: () => 2, toSeleString: () => "10-11",
    })) as never
    return c
  }

  const mountWithLigand = async () => {
    compFactory = ligandComp
    render(<NGLViewer spec={{ structures: [{ file_url: "https://example.test/a.pdb", name: "a.pdb" }] }} height={400} />)
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    await openPanel()
    // the active row's options are already expanded — open them when they aren't
    const chevron = screen.queryByRole("button", { name: "Show options for a.pdb" })
    if (chevron) fireEvent.click(chevron)
  }

  it("draws ligand ball+stick, contacts for the default types and a hydrophobicity surface", async () => {
    await mountWithLigand()
    fireEvent.click(screen.getByRole("switch", { name: "Show binding site" }))
    const calls = comps[0].addRepresentation.mock.calls
    expect(calls).toContainEqual(["ball+stick", expect.objectContaining({ sele: "ligand" })])
    const contact = calls.find((c) => c[0] === "contact")?.[1] as Record<string, unknown>
    expect(contact).toMatchObject({ hydrogenBond: true, weakHydrogenBond: true, hydrophobic: true })
    expect(contact.ionicInteraction).toBeUndefined()
    const surface = calls.find((c) => c[0] === "surface")?.[1] as Record<string, unknown>
    expect(surface).toMatchObject({ colorScheme: "hydrophobicity", surfaceType: "av" })
  })

  it("enabling an interaction type rebuilds the contact repr with it", async () => {
    await mountWithLigand()
    fireEvent.click(screen.getByRole("switch", { name: "Show binding site" }))
    fireEvent.click(screen.getByRole("switch", { name: "Ionic" }))
    const contact = comps[0].addRepresentation.mock.calls
      .filter((c) => c[0] === "contact")
      .at(-1)?.[1] as Record<string, unknown>
    expect(contact.ionicInteraction).toBe(true)
    expect(contact.hydrogenBond).toBe(true)
  })

  it("site op takes types + surface from the agent surface", async () => {
    await mountWithLigand()
    const s = (await studioControl("list")).result as any
    const sid = s.surfaces.find((x: any) => x.id.startsWith("ngl:"))?.id
    const res = await studioControl("call", sid, { op: "site", on: true, types: ["ionicInteraction"], surface: "gold" })
    expect(res.ok).toBe(true)
    const surface = comps[0].addRepresentation.mock.calls
      .filter((c) => c[0] === "surface")
      .at(-1)?.[1] as Record<string, unknown>
    expect(surface).toMatchObject({ colorValue: 0xffb020 })
    const contact = comps[0].addRepresentation.mock.calls
      .filter((c) => c[0] === "contact")
      .at(-1)?.[1] as Record<string, unknown>
    expect(contact.ionicInteraction).toBe(true)
  })

  it("an entry assembly selects the biomol assembly at load", async () => {
    compFactory = () => {
      const c = fakeComponent()
      ;(c.structure as Record<string, unknown>).biomolDict = { AU: {}, BU1: {} }
      return c
    }
    render(<NGLViewer spec={{ structures: [{ file_url: "https://example.test/a.pdb", name: "a.pdb", assembly: "BU1" }] }} height={400} />)
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    expect(comps[0].setDefaultAssembly).toHaveBeenCalledWith("BU1")
  })
})

describe("NGLViewer — agent surface (studio_control call ops)", () => {
  const surface = async () => {
    const r = await studioControl("list")
    return (r.result as any).surfaces.find((s: any) => s.id.startsWith("ngl:"))
  }

  it("registers as a callable surface while mounted", async () => {
    await mountLoaded()
    const s = await surface()
    expect(s).toBeTruthy()
    expect(s.caps).toContain("call")
  })

  it("snapshot returns a stored artifact to the caller — never a download", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("call", s.id, { op: "snapshot" })
    expect(r.ok).toBe(true)
    const res = r.result as any
    expect(stages[0].makeImage).toHaveBeenCalled()
    expect(api.agentUpload).toHaveBeenCalled()
    expect(res.image.path).toBe("/uploads/ngl-snap.png")
    expect(res.image.what).toBe("scene")
    expect(res.data_url).toBeUndefined()
    expect((window as any).NGL.download).not.toHaveBeenCalled()
  })

  it("spin op toggles the stage's spin state", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("call", s.id, { op: "spin", on: true })
    expect(r.ok).toBe(true)
    expect(stages[0].toggleSpin).toHaveBeenCalled()
    expect(r.state_after?.scene_bg).toBe("theme")
  })

  it("zoom with a sele reaches stage.autoView", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("call", s.id, { op: "zoom", sele: "polymer" })
    expect(r.ok).toBe(true)
    expect(stages[0].autoView).toHaveBeenCalledWith("polymer")
  })

  it("state exposes the loaded structures and the op vocabulary", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("state")
    const v = (r.result as any).surfaces[s.id]
    expect(v.kind).toBe("ngl")
    expect(v.ready).toBe(true)
    expect(v.structures.map((x: any) => x.name)).toEqual(["alpha.pdb", "beta.pdb"])
    expect(v.ops).toEqual(
      expect.arrayContaining(["snapshot", "rotate", "contacts", "export"])
    )
  })

  it("set_repr / set_visible reach the live components", async () => {
    await mountLoaded()
    const s = await surface()
    let r = await studioControl("call", s.id, { op: "set_repr", repr: "licorice", key: 2 })
    expect(r.ok).toBe(true)
    expect(comps[1].reps.at(-1)?.type).toBe("licorice")
    r = await studioControl("call", s.id, { op: "set_visible", name: "alpha.pdb", on: false })
    expect(r.ok).toBe(true)
    expect(comps[0].setVisibility).toHaveBeenCalledWith(false)
  })

  it("measure draws a distance representation and returns the value", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("call", s.id, { op: "measure", pairs: [[0, 1]] })
    expect(r.ok).toBe(true)
    expect(comps[0].reps.at(-1)?.type).toBe("distance")
    expect((r.result as any).distances).toHaveLength(1)
  })

  it("ops fail cleanly instead of throwing through the dispatch", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("call", s.id, { op: "highlight" }) // no sele
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe("op_failed")
  })

  it("a caller-supplied viewerId becomes the surface id and lands in state", async () => {
    render(<NGLViewer spec={spec} height={400} viewerId="file:w1:runbooks/a.rb:n3" ws="w1" />)
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    const s = await surface()
    expect(s.id).toBe("ngl:file:w1:runbooks/a.rb:n3")
    const st = await studioControl("state")
    const v = (st.result as any).surfaces[s.id]
    expect(v.viewer_id).toBe("ngl:file:w1:runbooks/a.rb:n3")
    expect(v.ws).toBe("w1")
  })

  it("pop-out hands the origin viewerId to the new window's stash", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null)
    Object.keys(localStorage)
      .filter((k) => k.startsWith("ngl-window-spec:"))
      .forEach((k) => localStorage.removeItem(k))
    render(<NGLViewer spec={spec} height={400} viewerId="file:w1:runbooks/a.rb:n3" ws="w1" />)
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    fireEvent.pointerDown(screen.getByRole("button", { name: "More options" }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open in new window" }))
    const stashed = Object.keys(localStorage)
      .filter((k) => k.startsWith("ngl-window-spec:"))
      .map((k) => JSON.parse(localStorage.getItem(k)!))
    expect(stashed).toHaveLength(1)
    expect(stashed[0].viewerId).toBe("file:w1:runbooks/a.rb:n3")
    expect(stashed[0].ws).toBe("w1")
    expect(open).toHaveBeenCalled()
    open.mockRestore()
  })

  it("unmounting removes the surface", async () => {
    const utils = await mountLoaded()
    const s = await surface()
    expect(s).toBeTruthy()
    utils.unmount()
    expect(await surface()).toBeUndefined()
  })

  it("set_look applies the preset's stage params", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("call", s.id, { op: "set_look", look: "studio" })
    expect(r.ok).toBe(true)
    const stageCalls = stages[0].setParameters.mock.calls.map((c) => c[0])
    expect(stageCalls).toContainEqual(
      expect.objectContaining({ lightIntensity: 1.5, fogNear: 55 })
    )
    // switching look rebuilds main reprs with the material floor
    expect(comps[0].addRepresentation.mock.calls.at(-1)![1]).toMatchObject({
      roughness: 0.25,
    })
  })

  it("set_look rejects an unknown look with the option list", async () => {
    await mountLoaded()
    const s = await surface()
    const r = await studioControl("call", s.id, { op: "set_look", look: "fancy" })
    expect(r.ok).toBe(false)
    expect(r.error?.message).toContain("flat, studio, publication")
  })
})

describe("NGLViewer — looks + auto preset", () => {
  it("spec.look applies at stage creation", async () => {
    render(<NGLViewer spec={{ ...spec, look: "studio" }} height={400} />)
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    expect(stages[0].setParameters).toHaveBeenCalledWith(
      expect.objectContaining({ lightIntensity: 1.5 })
    )
    // the material floor lands on the main representation
    expect(comps[0].addRepresentation.mock.calls[0][1]).toMatchObject({
      roughness: 0.25,
      metalness: 0.05,
    })
  })

  it("publication pins the scene light even in a dark app theme", async () => {
    document.documentElement.classList.add("dark")
    render(<NGLViewer spec={{ ...spec, look: "publication" }} height={400} />)
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    expect(stages[0].opts?.backgroundColor).toBe("#ffffff")
  })

  it("an explicit representation keeps its params under a look", async () => {
    render(
      <NGLViewer
        spec={{
          look: "studio",
          structures: [
            { file_url: "https://example.test/a.pdb", name: "a.pdb", representation: "licorice", options: { roughness: 0.9 } },
          ],
        }}
        height={400}
      />
    )
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    expect(comps[0].addRepresentation.mock.calls[0][0]).toBe("licorice")
    // explicit options win over the look's material floor
    expect(comps[0].addRepresentation.mock.calls[0][1]).toMatchObject({ roughness: 0.9 })
  })

  it("a spec without a representation gets the auto preset extras", async () => {
    await mountLoaded() // default spec: no representation on either entry
    for (const c of comps) {
      const types = c.addRepresentation.mock.calls.map((call) => [call[0], call[1]])
      expect(types[0][0]).toBe("cartoon")
      expect(types).toContainEqual(["ball+stick", expect.objectContaining({ sele: "ligand" })])
      expect(types).toContainEqual(["spacefill", expect.objectContaining({ sele: "ion" })])
    }
  })

  it("auto_preset:false on an entry skips the extras", async () => {
    render(
      <NGLViewer
        spec={{
          structures: [
            { file_url: "https://example.test/a.pdb", name: "a.pdb", auto_preset: false },
          ],
        }}
        height={400}
      />
    )
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    expect(comps[0].addRepresentation).toHaveBeenCalledTimes(1)
  })

  it("extras are skipped when the selection matches no atoms", async () => {
    compFactory = () => {
      const c = fakeComponent()
      c.structure.getAtomSet = vi.fn(() => ({ toArray: () => [] })) as never
      return c
    }
    render(<NGLViewer spec={{ structures: [{ file_url: "https://example.test/a.pdb", name: "a.pdb" }] }} height={400} />)
    await screen.findByRole("toolbar", { name: "Viewer tools" })
    expect(comps[0].addRepresentation).toHaveBeenCalledTimes(1)
  })
})

/* Control sweep — every ops-listed call against the real mounted viewer.
 * Asserts each returns ok:true (or the documented typed failure) so the
 * studio_control surface never silently no-ops. */
describe("NGLViewer — control sweep", () => {
  const callOp = async (op: string, args: object = {}) => {
    const s = (await studioControl("list")).result as any
    const sid = s.surfaces.find((x: any) => x.id.startsWith("ngl:"))?.id
    expect(sid, `surface for ${op}`).toBeTruthy()
    return studioControl("call", sid, { op, ...args })
  }

  it("every op answers — expected-ok ops succeed, others fail typed", async () => {
    await mountLoaded()

    // ops that should succeed against the fake stage/structure
    const expectOk: [string, object][] = [
      ["rotate", { degrees: 15 }],
      ["spin", { on: true }], ["spin", { on: false }],
      ["rock", { on: true }], ["rock", { on: false }],
      ["zoom", { factor: 1.5 }], ["zoom", { sele: "polymer" }],
      ["center", {}],
      ["reset_view", {}],
      ["highlight", { sele: "polymer" }],
      ["clear_highlights", {}],
      ["contacts", {}],
      ["interactions", {}],   // no annotations → {count:0, note}
      ["network", {}],        // no annotations → {note}
      ["describe", {}],
      ["export", {}],
      ["set_repr", { repr: "licorice" }],
      ["set_color", { scheme: "chainid" }],
      ["set_visible", { on: false }], ["set_visible", { on: true }],
      ["site", { on: true }],  // fake has no ligands → sites:false + warning
      ["set_look", { look: "flat" }],
      ["measure", { pairs: [[0, 1]] }],
      ["measure", { a: "polymer", b: "polymer" }],
      ["clear_measurements", {}],
      ["batch", { ops: [{ op: "spin", args: { on: true } }, { op: "rock", args: { on: true } }] }],
      ["snapshot", {}],
    ]
    for (const [op, args] of expectOk) {
      const r = await callOp(op, args)
      expect(r.ok, `op ${op}`).toBe(true)
      const res = r.result as Record<string, unknown>
      if (op === "site") expect(res.sites).toBe(false) // honest: no ligands on fake
      if (op === "zoom") expect((res as any).changed).toContain("camera")
    }

    // documented typed failures — never a silent no-op
    const expectFail: [string, object, string][] = [
      ["panel", { open: "network" }, "op_failed"],        // no ProLIF diagram
      ["snapshot", { what: "network" }, "op_failed"],     // network panel never opened
      ["unknown_op", {}, "op_failed"],   // dispatch wraps the throw
      ["set_repr", { represantation: "carton" }, "op_failed"],
    ]
    for (const [op, args, code] of expectFail) {
      const r = await callOp(op, args)
      expect(r.ok, `op ${op} should fail`).toBe(false)
      expect((r.error as { code: string }).code, `op ${op}`).toBe(code)
    }
  })

  it("state reports the mutations the sweep left behind", async () => {
    await mountLoaded()
    await callOp("set_repr", { repr: "licorice" })
    await callOp("rock", { on: true })
    const s = (await studioControl("list")).result as any
    const sid = s.surfaces.find((x: any) => x.id.startsWith("ngl:"))?.id
    const r = await studioControl("state")
    const v = (r.result as any).surfaces[sid]
    expect(v.structures[0].representation).toBe("licorice")
    expect(v.rocking).toBe(true)
  })
})
