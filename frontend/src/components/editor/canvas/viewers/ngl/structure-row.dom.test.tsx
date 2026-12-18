/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { StructureRow } from "./structure-row"
import type { ViewerItem } from "./types"
import { mkChain, mkCtl, mkItem } from "./test-helpers"

afterEach(cleanup)

function mount(item: ViewerItem, over: { active?: boolean } = {}) {
  const ctl = mkCtl({ items: [item] })
  const onShowSequence = vi.fn()
  render(
    <TooltipProvider>
      <StructureRow item={item} active={over.active ?? false} ctl={ctl} onShowSequence={onShowSequence} />
    </TooltipProvider>,
  )
  return { ctl, onShowSequence }
}

const btn = (n: string | RegExp) => screen.getByRole("button", { name: n })

describe("StructureRow — collapsed summary", () => {
  it("shows name and a size summary", () => {
    mount(mkItem({ chains: [mkChain("A", [1, 2, 3]), mkChain("B", [1, 2])] }))
    expect(screen.getByText("alpha.pdb")).toBeTruthy()
    expect(screen.getByText("2 chains · 5 residues")).toBeTruthy()
  })

  it("singular chain wording, no summary line when there are no chains", () => {
    const { unmount } = render(
      <TooltipProvider>
        <StructureRow item={mkItem({ chains: [mkChain("A", [1])] })} active={false} ctl={mkCtl()} onShowSequence={vi.fn()} />
      </TooltipProvider>,
    )
    expect(screen.getByText("1 chain · 1 residue")).toBeTruthy()
    unmount()
    render(
      <TooltipProvider>
        <StructureRow item={mkItem({ chains: [] })} active={false} ctl={mkCtl()} onShowSequence={vi.fn()} />
      </TooltipProvider>,
    )
    expect(screen.queryByText(/chain/)).toBeNull()
  })

  it("options are hidden until expanded (progressive disclosure)", () => {
    mount(mkItem())
    expect(screen.queryByLabelText("Representation for alpha.pdb")).toBeNull()
    fireEvent.click(btn("Show options for alpha.pdb"))
    expect(screen.getByLabelText("Representation for alpha.pdb")).toBeTruthy()
    expect(screen.getByLabelText("Color for alpha.pdb")).toBeTruthy()
  })

  it("the active row starts expanded and carries the active marker", () => {
    mount(mkItem(), { active: true })
    expect(screen.getByLabelText("Representation for alpha.pdb")).toBeTruthy()
    expect(document.querySelector("[data-active]")).toBeTruthy()
  })
})

describe("StructureRow — actions", () => {
  it("visibility toggle names the next state", () => {
    const { ctl } = mount(mkItem())
    fireEvent.click(btn("Hide alpha.pdb"))
    expect(ctl.toggleVisible).toHaveBeenCalledTimes(1)
  })

  it("a hidden structure reads as hidden", () => {
    mount(mkItem({ visible: false }))
    expect(btn("Show alpha.pdb").getAttribute("aria-pressed")).toBe("true")
  })

  it("name button selects the structure", () => {
    const { ctl } = mount(mkItem())
    fireEvent.click(screen.getByText("alpha.pdb").closest("button")!)
    expect(ctl.setActive).toHaveBeenCalledWith(1)
  })

  it("zoom button zooms that structure", () => {
    const item = mkItem()
    const { ctl } = mount(item)
    fireEvent.click(btn("Zoom to alpha.pdb"))
    expect(ctl.zoomTo).toHaveBeenCalledWith(item)
  })

  it("overflow menu: show sequence + remove", async () => {
    const item = mkItem()
    const { ctl, onShowSequence } = mount(item)
    const open = () => fireEvent.pointerDown(btn("More actions for alpha.pdb"), { button: 0, ctrlKey: false })
    open()
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show sequence" }))
    expect(onShowSequence).toHaveBeenCalledWith(item)
    open()
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from scene" }))
    expect(ctl.removeItem).toHaveBeenCalledWith(item)
  })

  it("no 'Show sequence' for a structure without polymer chains", async () => {
    mount(mkItem({ chains: [] }))
    fireEvent.pointerDown(btn("More actions for alpha.pdb"), { button: 0, ctrlKey: false })
    await screen.findByRole("menuitem", { name: "Remove from scene" })
    expect(screen.queryByRole("menuitem", { name: "Show sequence" })).toBeNull()
  })
})

describe("StructureRow — options", () => {
  const open = () => fireEvent.click(btn("Show options for alpha.pdb"))

  it("assembly picker only when the file defines several", () => {
    const { unmount } = render(
      <TooltipProvider>
        <StructureRow item={mkItem({ assemblies: ["AU"] })} active={true} ctl={mkCtl()} onShowSequence={vi.fn()} />
      </TooltipProvider>,
    )
    expect(screen.queryByLabelText("Biological assembly for alpha.pdb")).toBeNull()
    unmount()
    render(
      <TooltipProvider>
        <StructureRow item={mkItem({ assemblies: ["AU", "BU1"] })} active={true} ctl={mkCtl()} onShowSequence={vi.fn()} />
      </TooltipProvider>,
    )
    expect(screen.getByLabelText("Biological assembly for alpha.pdb")).toBeTruthy()
  })

  it("without ligands the binding-site switch is disabled and says why", () => {
    mount(mkItem({ compounds: [] }))
    open()
    const sw = screen.getByRole("switch", { name: "Show binding site" }) as HTMLButtonElement
    expect(sw.disabled).toBe(true)
    expect(screen.getByText("No ligands detected in this structure.")).toBeTruthy()
    expect(screen.queryByLabelText("Ligand for alpha.pdb")).toBeNull()
  })

  it("with ligands the switch works and a ligand picker appears", () => {
    const item = mkItem({ compounds: [{ label: "HEM 201:A", sele: "201:A" }] })
    const { ctl } = mount(item)
    open()
    expect(screen.getByLabelText("Ligand for alpha.pdb")).toBeTruthy()
    fireEvent.click(screen.getByRole("switch", { name: "Show binding site" }))
    expect(ctl.toggleSites).toHaveBeenCalledWith(item)
  })

  it("an enabled site can always be switched off, even if compounds vanish", () => {
    mount(mkItem({ compounds: [], sitesOn: true }))
    open()
    expect((screen.getByRole("switch", { name: "Show binding site" }) as HTMLButtonElement).disabled).toBe(false)
  })
})
