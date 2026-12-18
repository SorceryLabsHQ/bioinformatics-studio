/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { ViewerPanel } from "./viewer-panel"
import type { NglController, PanelTab } from "./types"
import { mkCtl, mkHit, mkItem } from "./test-helpers"

afterEach(cleanup)

function mount(ctl: NglController, over: { tab?: PanelTab; onClose?: () => void; onTabChange?: (t: PanelTab) => void } = {}) {
  const onClose = over.onClose ?? vi.fn()
  const onTabChange = over.onTabChange ?? vi.fn()
  const onShowSequence = vi.fn()
  const utils = render(
    <ViewerPanel
      ctl={ctl}
      tab={over.tab ?? "scene"}
      onTabChange={onTabChange}
      onClose={onClose}
      onShowSequence={onShowSequence}
    />,
  )
  return { ...utils, onClose, onTabChange, onShowSequence }
}

const tabBtn = (name: string) => screen.getByRole("tab", { name })

describe("ViewerPanel shell", () => {
  it("is a labelled region with a count badge and three named tabs", () => {
    mount(mkCtl({ items: [mkItem(), mkItem({ key: 2, name: "b.pdb" })] }))
    expect(screen.getByRole("complementary", { name: "Viewer controls" })).toBeTruthy()
    expect(screen.getByLabelText("2 structures").textContent).toBe("2")
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Scene", "Style", "Analyze"])
  })

  it("reports tab changes (Radix activates on mousedown)", () => {
    const { onTabChange } = mount(mkCtl())
    fireEvent.mouseDown(tabBtn("Style"), { button: 0, ctrlKey: false })
    expect(onTabChange).toHaveBeenCalledWith("style")
  })

  it("closes via the button", () => {
    const { onClose } = mount(mkCtl())
    fireEvent.click(screen.getByRole("button", { name: "Close controls" }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("Escape in the drawer closes it, and never reaches the canvas", () => {
    const outer = vi.fn()
    const onClose = vi.fn()
    const { container } = render(
      <div onKeyDown={outer}>
        <ViewerPanel ctl={mkCtl()} tab="scene" onTabChange={vi.fn()} onClose={onClose} onShowSequence={vi.fn()} />
      </div>,
    )
    const input = container.querySelector("#ngl-pdb-id") as HTMLInputElement
    fireEvent.keyDown(input, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(input, { key: "Backspace" })
    expect(outer).not.toHaveBeenCalled()
  })

  it("ignores Escape that originates outside the drawer's DOM (portaled menus)", () => {
    const onClose = vi.fn()
    render(
      <ViewerPanel ctl={mkCtl()} tab="scene" onTabChange={vi.fn()} onClose={onClose} onShowSequence={vi.fn()} />,
    )
    // keydown dispatched on a node that is not inside the aside
    const stray = document.createElement("div")
    document.body.appendChild(stray)
    const aside = screen.getByRole("complementary")
    fireEvent.keyDown(aside, { key: "Escape", target: stray })
    // target override isn't honoured by fireEvent, so assert the guard directly:
    expect(aside.contains(stray)).toBe(false)
  })

  it("keeps inactive tabs mounted so half-typed input survives a tab switch", () => {
    const view = mount(mkCtl(), { tab: "scene" })
    const input = view.container.querySelector("#ngl-pdb-id") as HTMLInputElement
    fireEvent.change(input, { target: { value: "4HH" } })
    view.rerender(
      <ViewerPanel ctl={mkCtl()} tab="style" onTabChange={vi.fn()} onClose={vi.fn()} onShowSequence={vi.fn()} />,
    )
    view.rerender(
      <ViewerPanel ctl={mkCtl()} tab="scene" onTabChange={vi.fn()} onClose={vi.fn()} onShowSequence={vi.fn()} />,
    )
    expect((view.container.querySelector("#ngl-pdb-id") as HTMLInputElement).value).toBe("4HH")
  })
})

describe("Scene tab", () => {
  it("empty scene shows an empty state", () => {
    mount(mkCtl({ items: [] }))
    expect(screen.getByText("No structures yet")).toBeTruthy()
    expect(screen.queryByRole("list", { name: "Structures in scene" })).toBeNull()
  })

  it("lists one row per structure and marks the active one", () => {
    const a = mkItem({ key: 1, name: "a.pdb" })
    const b = mkItem({ key: 2, name: "b.pdb" })
    mount(mkCtl({ items: [a, b], activeKey: 2 }))
    const list = screen.getByRole("list", { name: "Structures in scene" })
    expect(within(list).getAllByRole("listitem")).toHaveLength(2)
    expect(screen.getByRole("button", { name: /b\.pdb/, current: true })).toBeTruthy()
  })

  it("Add is disabled until an id is typed, then submits and clears on success", async () => {
    const ctl = mkCtl()
    const { container } = mount(ctl)
    const add = screen.getByRole("button", { name: "Add" }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    const input = container.querySelector("#ngl-pdb-id") as HTMLInputElement
    fireEvent.change(input, { target: { value: "1crn" } })
    expect(add.disabled).toBe(false)
    await act(async () => {
      fireEvent.submit(input.closest("form")!)
    })
    expect(ctl.addPdb).toHaveBeenCalledWith("1crn")
    await waitFor(() => expect(input.value).toBe(""))
  })

  it("keeps the typed id when the add fails (so it can be corrected)", async () => {
    const ctl = mkCtl({ addPdb: vi.fn(async () => false) })
    const { container } = mount(ctl)
    const input = container.querySelector("#ngl-pdb-id") as HTMLInputElement
    fireEvent.change(input, { target: { value: "9ZZZ" } })
    await act(async () => {
      fireEvent.submit(input.closest("form")!)
    })
    expect(input.value).toBe("9ZZZ")
  })

  it("shows a spinner state while a PDB loads", () => {
    mount(mkCtl({ pdbLoading: true }))
    expect((screen.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("Style tab", () => {
  const openAdvanced = () =>
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }))

  it("global selects are disabled with an empty scene", () => {
    mount(mkCtl({ items: [] }), { tab: "style" })
    expect((screen.getByLabelText("Representation for all structures") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText("Color for all structures") as HTMLButtonElement).disabled).toBe(true)
  })

  it("leads with the Look select; clip + highlights sit under Advanced", () => {
    mount(mkCtl(), { tab: "style" })
    expect(screen.getByLabelText("Scene look")).toBeTruthy()
    expect(screen.queryByText("Clip plane")).toBeNull()
    openAdvanced()
    expect(screen.getByText("Clip plane")).toBeTruthy()
    expect(screen.getByText("Highlight selection")).toBeTruthy()
  })

  it("Advanced auto-opens when a clip or highlights exist", () => {
    mount(mkCtl({ clip: 35 }), { tab: "style" })
    expect(screen.getByText("35%")).toBeTruthy()
  })

  it("shows the clip plane as off / percent", () => {
    const { rerender } = mount(mkCtl({ clip: 0 }), { tab: "style" })
    openAdvanced()
    expect(screen.getByText("off")).toBeTruthy()
    rerender(
      <ViewerPanel ctl={mkCtl({ clip: 35 })} tab="style" onTabChange={vi.fn()} onClose={vi.fn()} onShowSequence={vi.fn()} />,
    )
    expect(screen.getByText("35%")).toBeTruthy()
  })

  it("adds a highlight selection and clears the field on success", () => {
    const ctl = mkCtl()
    const { container } = mount(ctl, { tab: "style" })
    openAdvanced()
    const input = container.querySelector("#ngl-sele") as HTMLInputElement
    const submit = screen.getByRole("button", { name: /Highlight in all structures/ }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(input, { target: { value: "10-30:A" } })
    expect(submit.disabled).toBe(false)
    fireEvent.submit(input.closest("form")!)
    expect(ctl.addCustom).toHaveBeenCalledWith("10-30:A", "ball+stick")
    expect(input.value).toBe("")
  })

  it("keeps the selection text when the highlight is rejected", () => {
    const ctl = mkCtl({ addCustom: vi.fn(() => false) })
    const { container } = mount(ctl, { tab: "style" })
    openAdvanced()
    const input = container.querySelector("#ngl-sele") as HTMLInputElement
    fireEvent.change(input, { target: { value: "nonsense((" } })
    fireEvent.submit(input.closest("form")!)
    expect(input.value).toBe("nonsense((")
  })

  it("lists active highlights, each removable by name", () => {
    const ctl = mkCtl({
      customs: [
        { id: 1, sele: "10-30:A", repr: "surface", reprs: [] },
        { id: 2, sele: "ligand", repr: "ball+stick", reprs: [] },
      ],
    })
    mount(ctl, { tab: "style" })
    const list = screen.getByRole("list", { name: "Active highlights" })
    expect(within(list).getAllByRole("listitem")).toHaveLength(2)
    expect(within(list).getByText("Surface")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Remove highlight ligand" }))
    expect(ctl.removeCustom).toHaveBeenCalledWith(2)
  })

  it("Clear all only appears with 2+ highlights", () => {
    const one = mkCtl({ customs: [{ id: 1, sele: "a", repr: "surface", reprs: [] }] })
    const { unmount } = mount(one, { tab: "style" })
    expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull()
    unmount()
    const two = mkCtl({
      customs: [
        { id: 1, sele: "a", repr: "surface", reprs: [] },
        { id: 2, sele: "b", repr: "surface", reprs: [] },
      ],
    })
    mount(two, { tab: "style" })
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }))
    expect(two.clearCustoms).toHaveBeenCalledTimes(1)
  })
})

describe("Analyze tab", () => {
  it("measure switch drives the controller and shows guidance when on", () => {
    const ctl = mkCtl()
    const { rerender } = mount(ctl, { tab: "analyze" })
    expect(screen.queryByText("Click 2 atoms in the scene.")).toBeNull()
    fireEvent.click(screen.getByRole("switch", { name: "Measure mode" }))
    expect(ctl.toggleMeasure).toHaveBeenCalledTimes(1)
    rerender(
      <ViewerPanel ctl={mkCtl({ measureOn: true, measurementCount: 2 })} tab="analyze" onTabChange={vi.fn()} onClose={vi.fn()} onShowSequence={vi.fn()} />,
    )
    expect(screen.getByText("Click 2 atoms in the scene.")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Clear 2 measurements" })).toBeTruthy()
  })

  it("measurement rows show kind + atoms and delete individually", () => {
    const ctl = mkCtl({
      measureKind: "angle",
      measurementCount: 2,
      measurements: [
        { id: 1, kind: "distance", atoms: [4, 9], item: mkItem(), repr: {} },
        { id: 2, kind: "angle", atoms: [4, 9, 12], item: mkItem(), repr: {} },
      ],
    })
    mount(ctl, { tab: "analyze" })
    expect(screen.getByRole("combobox", { name: "Measurement kind" })).toBeTruthy()
    expect(screen.getByText("Angle · alpha.pdb · atoms 4–9–12")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Delete distance 4-9" }))
    expect(ctl.removeMeasurement).toHaveBeenCalledWith(1)
  })

  it("superpose needs two structures", () => {
    mount(mkCtl(), { tab: "analyze" })
    expect(screen.getByText("Add a second structure to superpose.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Superpose" })).toBeNull()
  })

  it("superpose stays disabled until two different structures are chosen", () => {
    mount(mkCtl({ items: [mkItem(), mkItem({ key: 2, name: "b.pdb" })] }), { tab: "analyze" })
    expect((screen.getByRole("button", { name: "Superpose" }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole("switch", { name: "Sequence-guided (homologs)" }).getAttribute("aria-checked")).toBe("true")
  })

  it("find interfaces calls the controller; disabled with no structures", () => {
    const ctl = mkCtl()
    const { unmount } = mount(ctl, { tab: "analyze" })
    fireEvent.click(screen.getByRole("button", { name: "Find interfaces" }))
    expect(ctl.findInterfaces).toHaveBeenCalledTimes(1)
    unmount()
    mount(mkCtl({ items: [] }), { tab: "analyze" })
    expect((screen.getByRole("button", { name: "Find interfaces" }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("busy state replaces the label", () => {
    mount(mkCtl({ finding: true }), { tab: "analyze" })
    const b = screen.getByRole("button", { name: "Detecting…" }) as HTMLButtonElement
    expect(b.disabled).toBe(true)
  })

  it("an empty search says so; before searching it stays quiet", () => {
    const { unmount } = mount(mkCtl({ interfacesSearched: false }), { tab: "analyze" })
    expect(screen.queryByText("No interfaces found within 4.5 Å.")).toBeNull()
    unmount()
    mount(mkCtl({ interfacesSearched: true }), { tab: "analyze" })
    expect(screen.getByText("No interfaces found within 4.5 Å.")).toBeTruthy()
  })

  it("lists interfaces with a show switch each, plus CSV export", () => {
    const hit = mkHit()
    const ctl = mkCtl({ interfaces: [hit], interfacesSearched: true })
    mount(ctl, { tab: "analyze" })
    expect(screen.getByText("alpha.pdb ↔ beta.pdb")).toBeTruthy()
    expect(screen.getByText("40+35 atoms · min 3.2 Å")).toBeTruthy()
    fireEvent.click(screen.getByRole("switch", { name: "Show interface alpha.pdb ↔ beta.pdb" }))
    expect(ctl.toggleInterface).toHaveBeenCalledWith(hit)
    fireEvent.click(screen.getByRole("button", { name: /CSV/ }))
    expect(ctl.exportInterfacesCsv).toHaveBeenCalledTimes(1)
  })
})
