/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { SequenceDock } from "./sequence-dock"
import type { NglController, SeqSel, ViewerItem } from "./types"
import { mkChain, mkCtl, mkItem } from "./test-helpers"

afterEach(cleanup)

function mount(item: ViewerItem, over: { ctl?: Partial<NglController>; panelOpen?: boolean } = {}) {
  const ctl = mkCtl({ items: [item], ...over.ctl })
  const onClose = vi.fn()
  const utils = render(
    <SequenceDock ctl={ctl} item={item} panelOpen={over.panelOpen ?? false} onClose={onClose} />,
  )
  const strip = screen.getByRole("listbox")
  const cell = (chain: string, resno: number) =>
    utils.container.querySelector(`[data-chain="${chain}"][data-resno="${resno}"]`) as HTMLElement
  return { ctl, onClose, strip, cell, ...utils }
}

describe("SequenceDock — rendering", () => {
  it("is a labelled section; the strip is a multi-select listbox", () => {
    const { strip } = mount(mkItem())
    expect(screen.getByRole("region", { name: "Sequence of alpha.pdb" })).toBeTruthy()
    expect(strip.getAttribute("aria-multiselectable")).toBe("true")
    expect(strip.tabIndex).toBe(0)
  })

  it("renders every residue of every chain, grouped and named", () => {
    const item = mkItem({ chains: [mkChain("A", [1, 2, 3]), mkChain("B", [1, 2])] })
    const { strip } = mount(item)
    expect(within(strip).getAllByRole("option")).toHaveLength(5)
    expect(within(strip).getByRole("group", { name: "Chain A" })).toBeTruthy()
    expect(within(strip).getByRole("group", { name: "Chain B" })).toBeTruthy()
  })

  it("labels ruler ticks on the first residue and every 10th", () => {
    const { container } = mount(
      mkItem({ chains: [mkChain("A", [8, 9, 10, 11, 12, 20])] }),
    )
    const ticks = [...container.querySelectorAll("[aria-hidden].tabular-nums")].map((t) => t.textContent)
    expect(ticks).toEqual(["8", "10", "20"])
  })

  it("residue tooltips carry letter, number, chain and ligand proximity", () => {
    const { cell } = mount(mkItem({ chains: [mkChain("A", [3, 4], [4])] }))
    expect(cell("A", 3).title).toMatch(/ 3:A$/)
    expect(cell("A", 4).title).toMatch(/ 4:A · near ligand$/)
  })

  it("clears the open drawer when it is showing", () => {
    const { rerender, container } = mount(mkItem(), { panelOpen: false })
    const dock = () => container.querySelector("section") as HTMLElement
    expect(dock().style.right).toBe("0.5rem")
    rerender(<SequenceDock ctl={mkCtl()} item={mkItem()} panelOpen={true} onClose={vi.fn()} />)
    expect(dock().style.right).toContain("300px")
  })

  it("prompts for a selection when there is none, and offers no actions", () => {
    mount(mkItem())
    expect(screen.getByText("Drag across residues to select")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /Isolate/ })).toBeNull()
  })

  it("close button", () => {
    const { onClose } = mount(mkItem())
    fireEvent.click(screen.getByRole("button", { name: "Close sequence" }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe("SequenceDock — structure switcher", () => {
  it("single structure: plain title", () => {
    mount(mkItem())
    expect(screen.getByRole("heading", { name: "alpha.pdb" })).toBeTruthy()
    expect(screen.queryByLabelText("Structure shown in sequence")).toBeNull()
  })

  it("several structures: a picker instead of a title", () => {
    const a = mkItem()
    const b = mkItem({ key: 2, name: "beta.pdb" })
    mount(a, { ctl: { items: [a, b] } })
    expect(screen.getByLabelText("Structure shown in sequence")).toBeTruthy()
    expect(screen.queryByRole("heading", { name: "alpha.pdb" })).toBeNull()
  })

  it("structures without chains are not offered", () => {
    const a = mkItem()
    const b = mkItem({ key: 2, name: "ligand-only.pdb", chains: [] })
    mount(a, { ctl: { items: [a, b] } })
    expect(screen.queryByLabelText("Structure shown in sequence")).toBeNull()
  })
})

describe("SequenceDock — mouse selection", () => {
  it("mousedown selects a single residue", () => {
    const item = mkItem()
    const { ctl, cell } = mount(item)
    fireEvent.mouseDown(cell("A", 4))
    expect(ctl.setSeqSel).toHaveBeenCalledWith(item, { chain: "A", a: 4, b: 4 })
  })

  it("dragging extends the range from the anchor", () => {
    const item = mkItem()
    const { ctl, cell } = mount(item)
    fireEvent.mouseDown(cell("A", 3))
    fireEvent.mouseOver(cell("A", 6))
    expect(ctl.setSeqSel).toHaveBeenLastCalledWith(item, { chain: "A", a: 3, b: 6 })
    fireEvent.mouseOver(cell("A", 2))
    expect(ctl.setSeqSel).toHaveBeenLastCalledWith(item, { chain: "A", a: 3, b: 2 })
  })

  it("a drag stays on its chain", () => {
    const item = mkItem({ chains: [mkChain("A", [1, 2, 3]), mkChain("B", [1, 2, 3])] })
    const { ctl, cell } = mount(item)
    fireEvent.mouseDown(cell("A", 1))
    ;(ctl.setSeqSel as ReturnType<typeof vi.fn>).mockClear()
    fireEvent.mouseOver(cell("B", 2))
    expect(ctl.setSeqSel).not.toHaveBeenCalled()
  })

  it("hover without a button held changes nothing", () => {
    const { ctl, cell } = mount(mkItem())
    fireEvent.mouseOver(cell("A", 5))
    expect(ctl.setSeqSel).not.toHaveBeenCalled()
  })

  it("mouseup anywhere ends the drag", () => {
    const { ctl, cell } = mount(mkItem())
    fireEvent.mouseDown(cell("A", 2))
    fireEvent.mouseUp(window)
    ;(ctl.setSeqSel as ReturnType<typeof vi.fn>).mockClear()
    fireEvent.mouseOver(cell("A", 8))
    expect(ctl.setSeqSel).not.toHaveBeenCalled()
  })

  it("focuses the strip so the keyboard works right after a click", () => {
    const { cell, strip } = mount(mkItem())
    fireEvent.mouseDown(cell("A", 1))
    expect(document.activeElement).toBe(strip)
  })
})

describe("SequenceDock — keyboard selection", () => {
  it("arrow keys select via the shared movement rules", () => {
    const item = mkItem()
    const { ctl, strip } = mount(item)
    fireEvent.keyDown(strip, { key: "ArrowRight" })
    expect(ctl.setSeqSel).toHaveBeenLastCalledWith(item, { chain: "A", a: 1, b: 1 })
  })

  it("Shift extends from the anchor", () => {
    const item = mkItem({ seqSel: { chain: "A", a: 3, b: 3 } })
    const { ctl, strip } = mount(item)
    fireEvent.keyDown(strip, { key: "ArrowRight", shiftKey: true })
    expect(ctl.setSeqSel).toHaveBeenLastCalledWith(item, { chain: "A", a: 3, b: 4 })
  })

  it("Home / End jump to the chain ends", () => {
    const item = mkItem({ seqSel: { chain: "A", a: 5, b: 5 } })
    const { ctl, strip } = mount(item)
    fireEvent.keyDown(strip, { key: "End" })
    expect((ctl.setSeqSel as ReturnType<typeof vi.fn>).mock.lastCall?.[1].b).toBe(12)
    fireEvent.keyDown(strip, { key: "Home" })
    expect((ctl.setSeqSel as ReturnType<typeof vi.fn>).mock.lastCall?.[1].b).toBe(1)
  })

  it("Escape clears an existing selection; with none it is ignored", () => {
    const sel: SeqSel = { chain: "A", a: 2, b: 4 }
    const item = mkItem({ seqSel: sel })
    const { ctl, strip, unmount } = mount(item)
    fireEvent.keyDown(strip, { key: "Escape" })
    expect(ctl.setSeqSel).toHaveBeenCalledWith(item, null)
    unmount()
    const none = mount(mkItem())
    fireEvent.keyDown(none.strip, { key: "Escape" })
    expect(none.ctl.setSeqSel).not.toHaveBeenCalled()
  })

  it("other keys do nothing and are not swallowed by the strip", () => {
    const { ctl, strip } = mount(mkItem())
    fireEvent.keyDown(strip, { key: "a" })
    expect(ctl.setSeqSel).not.toHaveBeenCalled()
  })

  it("keys never leak to the canvas", () => {
    const outer = vi.fn()
    const item = mkItem()
    const ctl = mkCtl({ items: [item] })
    render(
      <div onKeyDown={outer}>
        <SequenceDock ctl={ctl} item={item} panelOpen={false} onClose={vi.fn()} />
      </div>,
    )
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Delete" })
    expect(outer).not.toHaveBeenCalled()
  })
})

describe("SequenceDock — selection actions", () => {
  const selected = () => mkItem({ seqSel: { chain: "A", a: 3, b: 6 } })

  it("shows the range + residue count and highlights the covered cells", () => {
    const { cell } = mount(selected())
    expect(screen.getByText("3-6:A · 4 residues")).toBeTruthy()
    expect(cell("A", 3).getAttribute("aria-selected")).toBe("true")
    expect(cell("A", 6).getAttribute("aria-selected")).toBe("true")
    expect(cell("A", 7).getAttribute("aria-selected")).toBe("false")
  })

  it("single-residue wording", () => {
    mount(mkItem({ seqSel: { chain: "A", a: 5, b: 5 } }))
    expect(screen.getByText("5:A · 1 residue")).toBeTruthy()
  })

  it("each action has a text name and calls its own handler", () => {
    const item = selected()
    const { ctl } = mount(item)
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
    click("Isolate")
    click("Highlight")
    click("Hide")
    click("Zoom")
    click("Reset isolate, highlights and selection")
    expect(ctl.seqIsolate).toHaveBeenCalledWith(item)
    expect(ctl.seqHighlight).toHaveBeenCalledWith(item)
    expect(ctl.seqHide).toHaveBeenCalledWith(item)
    expect(ctl.seqZoom).toHaveBeenCalledWith(item)
    expect(ctl.seqReset).toHaveBeenCalledWith(item)
  })
})
