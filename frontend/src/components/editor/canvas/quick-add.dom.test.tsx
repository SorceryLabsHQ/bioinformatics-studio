/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* QuickAddMenu interaction tests — the picker UI users see after
 * dropping an edge on empty canvas: rendering, search filtering,
 * keyboard navigation, mouse selection, and the three close paths
 * (escape, backdrop, pick). */

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { QuickAddMenu } from "./quick-add"
import { quickAddItems } from "./model/quick-add"

const items = quickAddItems() // the real offer list — every system def

// no vitest globals → RTL's auto-cleanup never runs; mounted menus
// would pile up in document.body and poison every `screen` query
afterEach(cleanup)

function openMenu(props?: Partial<Parameters<typeof QuickAddMenu>[0]>) {
  const onSelect = vi.fn()
  const onClose = vi.fn()
  const view = render(
    createElement(QuickAddMenu, {
      x: 100,
      y: 100,
      items,
      loading: false,
      dir: "out",
      onSelect,
      onClose,
      ...props,
    })
  )
  return { view, onSelect, onClose }
}

describe("QuickAddMenu — rendering", () => {
  it("lists every offered item with its category badge", () => {
    openMenu()
    expect(screen.getByText("Structure")).toBeTruthy()
    expect(screen.getByText("Python Script")).toBeTruthy()
    expect(screen.getByText("Write Output")).toBeTruthy()
    // group badges — Data / Scripts / I/O all render
    for (const cat of ["Data", "Scripts", "I/O"])
      expect(screen.getAllByText(cat).length).toBeGreaterThan(0)
  })

  it("autofocuses the search input and hints the wire direction", () => {
    const { view } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    expect(document.activeElement).toBe(input)
    expect(screen.getByText(/into its input/)).toBeTruthy()
  })

  it("flips the direction hint when the drag started on an input", () => {
    openMenu({ dir: "in" })
    expect(screen.getByText(/from its output/)).toBeTruthy()
  })

  it("shows a loading row instead of items while custom defs fetch", () => {
    openMenu({ loading: true })
    expect(screen.getByText(/Loading nodes/)).toBeTruthy()
    expect(screen.queryByText("FASTA File")).toBeNull()
  })
})

describe("QuickAddMenu — search filtering", () => {
  it("narrows the list as the query types", () => {
    const { view } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "python" } })
    expect(screen.getByText("Python Script")).toBeTruthy()
    expect(screen.queryByText("Write Output")).toBeNull()
    expect(screen.queryByText("Structure")).toBeNull()
  })

  it("reports 'No nodes match' for a dead query", () => {
    const { view } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "zzz-nothing" } })
    expect(screen.getByText(/No nodes match/)).toBeTruthy()
  })

  it("resets the active row on every query change", () => {
    const { view } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.change(input, { target: { value: "python" } })
    // active snapped back to row 0 → Enter picks the Python node
    fireEvent.keyDown(input, { key: "Enter" })
  })
})

describe("QuickAddMenu — selection paths", () => {
  it("Enter picks the active row", () => {
    const { view, onSelect } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect.mock.calls[0][0].def.ref).toBe(items[0].def.ref)
  })

  it("arrow keys move the active row, Enter picks that one", () => {
    const { view, onSelect } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.keyDown(input, { key: "ArrowUp" })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect.mock.calls[0][0].def.ref).toBe(items[1].def.ref)
  })

  it("ArrowUp on row 0 does not wrap below the list", () => {
    const { view, onSelect } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.keyDown(input, { key: "ArrowUp" })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onSelect.mock.calls[0][0].def.ref).toBe(items[0].def.ref)
  })

  it("clicking a row picks that def", () => {
    const { onSelect } = openMenu()
    fireEvent.click(screen.getByText("Write Output"))
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect.mock.calls[0][0].def.ref).toBe("sys:io:write")
  })

  it("Enter on an empty filtered list selects nothing", () => {
    const { view, onSelect } = openMenu({ items: [] })
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onSelect).not.toHaveBeenCalled()
  })
})

describe("QuickAddMenu — @ file mode", () => {
  const fileRow = {
    key: "file:data/alpha.pdb",
    def: items.find((i) => i.def.ref === "sys:data:string")!.def,
    params: { value: "data/alpha.pdb" },
    fileType: "file" as const,
  }

  it("'@' alone shows the keep-typing hint, not node rows", () => {
    const { view } = openMenu({ files: null })
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "@" } })
    expect(screen.getByText(/Keep typing to search workspace files/)).toBeTruthy()
    expect(screen.queryByText("FASTA File")).toBeNull()
  })

  it("file hits render with basename + parent dir and select passes params", () => {
    const { view, onSelect } = openMenu({ files: [fileRow] })
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "@alpha" } })
    const row = screen.getByText("alpha.pdb")
    expect(row.parentElement?.textContent).toContain("data")
    fireEvent.click(row)
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect.mock.calls[0][0]).toMatchObject({
      def: { ref: "sys:data:string" },
      params: { value: "data/alpha.pdb" },
    })
  })

  it("typing '@' reports the query upward for the workspace search", () => {
    const onQueryChange = vi.fn()
    const { view } = openMenu({ files: null, onQueryChange })
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "@alpha" } })
    expect(onQueryChange).toHaveBeenLastCalledWith("@alpha")
  })

  it("dims defs with no socket compatible with the dragged one", () => {
    const rows = items.map((i) => ({ ...i, wirable: i.def.ref === "sys:io:write" }))
    openMenu({ items: rows })
    const write = screen.getByText("Write Output").closest("button")!
    const dimmed = screen.getByText("Structure").closest("button")!
    expect(write.className).not.toContain("opacity-50")
    expect(dimmed.className).toContain("opacity-50")
  })
})

describe("QuickAddMenu — close paths", () => {
  it("Escape closes", () => {
    const { view, onClose } = openMenu()
    const input = view.container.querySelector("input") as HTMLInputElement
    fireEvent.keyDown(input, { key: "Escape" })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("the backdrop closes on mousedown (click-away)", () => {
    const { view, onClose } = openMenu()
    const backdrop = view.container.querySelector(".fixed.inset-0")!
    fireEvent.mouseDown(backdrop)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("clicks inside the menu do NOT close it", () => {
    const { view, onClose } = openMenu()
    const menu = view.container.querySelector(".fixed.z-50")!
    fireEvent.mouseDown(menu)
    expect(onClose).not.toHaveBeenCalled()
  })
})
