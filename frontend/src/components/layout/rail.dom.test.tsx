/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { Rail } from "@/components/layout/rail"
import { RAIL_MIME, type PanelItemId, type PanelSide } from "@/lib/rail-items"

/* The unified rail's drag contract: items carry RAIL_MIME, a rail shows
 * an insertion marker on dragover, and a drop reports (id, index) to
 * its onMove. happy-dom swaps in its own DataTransfer for RTL's
 * fireEvent and drops clientY, so drags are dispatched manually —
 * e.dataTransfer stays our mock and coordinates arrive like a browser. */

type DT = ReturnType<typeof mockDataTransfer>

function mockDataTransfer(types: string[] = [RAIL_MIME]) {
  const data: Record<string, string> = {}
  return {
    data,
    types,
    effectAllowed: "all",
    dropEffect: "none",
    setData(t: string, v: string) {
      data[t] = v
      if (!types.includes(t)) types.push(t)
    },
    getData(t: string) {
      return data[t] ?? ""
    },
  } as unknown as DataTransfer
}

function fireDrag(
  el: Element,
  type: "dragstart" | "dragover" | "drop" | "dragleave" | "dragend",
  init: { clientY?: number; relatedTarget?: EventTarget | null; dataTransfer?: DT } = {},
) {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(ev, init)
  // act() — raw dispatchEvent skips fireEvent's flush wrapper
  act(() => {
    el.dispatchEvent(ev)
  })
  return ev
}

interface Setup {
  onSelect: ReturnType<typeof vi.fn>
  onMove: Record<PanelSide, ReturnType<typeof vi.fn>>
  onTogglePin: ReturnType<typeof vi.fn>
  nav: (side: PanelSide) => HTMLElement
  itemButton: (label: string) => HTMLElement
}

function mountRails(opts?: {
  left?: PanelItemId[]
  right?: PanelItemId[]
  pinned?: PanelItemId[]
}): Setup {
  const onSelect = vi.fn()
  const onTogglePin = vi.fn()
  const onMove = {
    left: vi.fn<(id: PanelItemId, toSide: PanelSide, index: number) => void>(),
    right: vi.fn<(id: PanelItemId, toSide: PanelSide, index: number) => void>(),
  }
  const utils = render(
    <>
      <Rail
        side="left"
        items={opts?.left ?? ["files", "nodes", "packages"]}
        active="files"
        pinnedIds={opts?.pinned ?? []}
        onSelect={onSelect}
        onTogglePin={onTogglePin}
        onMove={onMove.left}
      />
      <Rail
        side="right"
        items={opts?.right ?? ["chat"]}
        active="chat"
        pinnedIds={opts?.pinned ?? []}
        onSelect={onSelect}
        onTogglePin={onTogglePin}
        onMove={onMove.right}
      />
    </>,
  )
  return {
    onSelect,
    onMove,
    onTogglePin,
    nav: (side) =>
      utils.container.querySelector(
        `nav[aria-label="${side} panel rail"]`,
      ) as HTMLElement,
    itemButton: (label) =>
      utils.container.querySelector(
        `button[aria-label="${label}"]`,
      ) as HTMLElement,
  }
}

/** give each rail item a real rect — index 0 occupies y 0-40, etc. */
function stubRects(nav: HTMLElement) {
  nav.querySelectorAll("[data-rail-item]").forEach((el, i) => {
    ;(el as HTMLElement).getBoundingClientRect = () =>
      ({
        top: i * 40,
        bottom: i * 40 + 40,
        left: 0,
        right: 40,
      }) as DOMRect
  })
}

beforeEach(() => cleanup())

describe("rendering", () => {
  it("renders every item with its registry icon + label", () => {
    const { itemButton } = mountRails()
    for (const label of ["Files", "Nodes", "Package Manager", "Chat"])
      expect(itemButton(label)).toBeTruthy()
  })

  it("marks the active item and mirrors the accent per side", () => {
    const { itemButton } = mountRails()
    expect(itemButton("Files").className).toContain("before:-left-1")
    expect(itemButton("Chat").className).toContain("before:-right-1")
    expect(itemButton("Nodes").className).not.toContain("before:-left-1")
    expect(itemButton("Chat").className).not.toContain("before:-left-1")
  })

  it("click selects the item", () => {
    const { itemButton, onSelect } = mountRails()
    fireEvent.click(itemButton("Chat"))
    expect(onSelect).toHaveBeenCalledWith("chat")
  })

  it("shows the pinned dot + (Pinned) label", () => {
    const { itemButton } = mountRails({ pinned: ["files"] })
    const btn = itemButton("Files (Pinned)")
    expect(btn.querySelector(".bg-green-500")).toBeTruthy()
  })
})

describe("drag source", () => {
  it("dragstart carries the item id under the rail mime", () => {
    const { itemButton } = mountRails()
    const dt = mockDataTransfer([])
    fireDrag(itemButton("Files"), "dragstart", { dataTransfer: dt })
    expect(dt.getData(RAIL_MIME)).toBe("files")
    expect(dt.effectAllowed).toBe("move")
  })

  it("dims the dragged item, restores on dragend", () => {
    const { itemButton } = mountRails()
    const btn = itemButton("Files")
    fireDrag(btn, "dragstart", { dataTransfer: mockDataTransfer([]) })
    expect(btn.className).toContain("opacity-40")
    fireDrag(btn, "dragend")
    expect(btn.className).not.toContain("opacity-40")
  })
})

describe("drop target", () => {
  it("dragover shows the insertion marker at the hovered slot", () => {
    const { nav, itemButton } = mountRails({ right: ["chat", "hub"] })
    stubRects(nav("right"))
    fireDrag(itemButton("Files"), "dragstart", { dataTransfer: mockDataTransfer([]) })
    const dt = mockDataTransfer()
    const ev = fireDrag(nav("right"), "dragover", { clientY: 50, dataTransfer: dt })
    expect(dt.dropEffect).toBe("move")
    expect(ev.defaultPrevented).toBe(true)
    const markers = nav("right").querySelectorAll("[data-drop-marker]")
    expect(markers).toHaveLength(1)
    // y=50 is past item-0's midpoint (20) but before item-1's (60) → slot 1
    const items = [...nav("right").querySelectorAll("[data-rail-item]")]
    expect(markers[0].nextElementSibling).toBe(items[1])
  })

  it("drop reports the item id and insertion index", () => {
    const { nav, itemButton, onMove } = mountRails()
    stubRects(nav("right"))
    fireDrag(itemButton("Files"), "dragstart", { dataTransfer: mockDataTransfer([]) })
    const dt = mockDataTransfer()
    dt.setData(RAIL_MIME, "files")
    fireDrag(nav("right"), "drop", { clientY: 10, dataTransfer: dt })
    expect(onMove.right).toHaveBeenCalledWith("files", "right", 0)
  })

  it("a drop mid-rail lands between items", () => {
    const { nav, onMove } = mountRails()
    stubRects(nav("right"))
    const dt = mockDataTransfer()
    dt.setData(RAIL_MIME, "nodes")
    fireDrag(nav("right"), "drop", { clientY: 50, dataTransfer: dt })
    expect(onMove.right).toHaveBeenCalledWith("nodes", "right", 1)
  })

  it("same-rail drops reorder via the same path", () => {
    const { nav, onMove } = mountRails()
    stubRects(nav("left"))
    const dt = mockDataTransfer()
    dt.setData(RAIL_MIME, "files")
    fireDrag(nav("left"), "drop", { clientY: 200, dataTransfer: dt })
    expect(onMove.left).toHaveBeenCalledWith("files", "left", 3)
  })

  it("an empty rail accepts a drop at index 0", () => {
    const { nav, onMove } = mountRails({ right: [] })
    const dt = mockDataTransfer()
    dt.setData(RAIL_MIME, "files")
    fireDrag(nav("right"), "drop", { clientY: 10, dataTransfer: dt })
    expect(onMove.right).toHaveBeenCalledWith("files", "right", 0)
  })

  it("ignores drags that aren't rail items", () => {
    const { nav, onMove } = mountRails()
    const dt = mockDataTransfer(["text/plain"])
    dt.setData("text/plain", "hello")
    const ev = fireDrag(nav("right"), "dragover", { clientY: 10, dataTransfer: dt })
    expect(ev.defaultPrevented).toBe(false)
    expect(nav("right").querySelector("[data-drop-marker]")).toBeNull()
    fireDrag(nav("right"), "drop", { clientY: 10, dataTransfer: dt })
    expect(onMove.right).not.toHaveBeenCalled()
  })

  it("ignores drops carrying an unknown item id", () => {
    const { nav, onMove } = mountRails()
    const dt = mockDataTransfer()
    dt.setData(RAIL_MIME, "not-an-item")
    fireDrag(nav("right"), "drop", { clientY: 10, dataTransfer: dt })
    expect(onMove.right).not.toHaveBeenCalled()
  })

  it("clears the marker when the drag leaves the rail", () => {
    const { nav } = mountRails()
    stubRects(nav("right"))
    fireDrag(nav("right"), "dragover", { clientY: 10, dataTransfer: mockDataTransfer() })
    expect(nav("right").querySelector("[data-drop-marker]")).toBeTruthy()
    fireDrag(nav("right"), "dragleave", { relatedTarget: null })
    expect(nav("right").querySelector("[data-drop-marker]")).toBeNull()
  })

  it("keeps the marker when moving between a rail's own children", () => {
    const { nav } = mountRails()
    stubRects(nav("right"))
    fireDrag(nav("right"), "dragover", { clientY: 10, dataTransfer: mockDataTransfer() })
    const child = nav("right").querySelector("button")!
    fireDrag(nav("right"), "dragleave", { relatedTarget: child })
    expect(nav("right").querySelector("[data-drop-marker]")).toBeTruthy()
  })
})

describe("context menu", () => {
  it("offers Move to the opposite rail", async () => {
    const { itemButton, onMove } = mountRails()
    fireEvent.contextMenu(itemButton("Files"))
    const item = await vi.waitFor(() => {
      const el = document.querySelector('[data-testid="move-to-right-files"]')
      if (!el) throw new Error("menu not open")
      return el as HTMLElement
    })
    fireEvent.click(item)
    expect(onMove.left).toHaveBeenCalledWith("files", "right", Number.MAX_SAFE_INTEGER)
  })

  it("right-rail items offer Move to left panel", async () => {
    const { itemButton, onMove } = mountRails()
    fireEvent.contextMenu(itemButton("Chat"))
    const item = await vi.waitFor(() => {
      const el = document.querySelector('[data-testid="move-to-left-chat"]')
      if (!el) throw new Error("menu not open")
      return el as HTMLElement
    })
    fireEvent.click(item)
    expect(onMove.right).toHaveBeenCalledWith("chat", "left", Number.MAX_SAFE_INTEGER)
  })

  it("pin toggles via the menu", async () => {
    const { itemButton, onTogglePin } = mountRails()
    fireEvent.contextMenu(itemButton("Files"))
    const item = await vi.waitFor(() => {
      const el = [...document.querySelectorAll('[role="menuitem"]')].find(
        (m) => m.textContent === "Pin",
      )
      if (!el) throw new Error("menu not open")
      return el as HTMLElement
    })
    fireEvent.click(item)
    expect(onTogglePin).toHaveBeenCalledWith("files")
  })
})
