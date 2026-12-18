/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Repro: collapsing a data node must not send React into an update-depth
 * loop — the doc-state collapse path (toggleCollapse) plus the layout
 * measure effect interacting with RF's node resync. */

import { describe, expect, it, vi, beforeAll } from "vitest"
import { render, waitFor, fireEvent, cleanup } from "@testing-library/react"
import { createElement } from "react"

const readFile = vi.fn()
const writeFile = vi.fn()
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      readFile: (...a: unknown[]) => readFile(...a),
      writeFile: (...a: unknown[]) => writeFile(...a),
      setSetting: vi.fn().mockResolvedValue(undefined),
    },
  }
})

import { CanvasEditor } from "./canvas-editor"
import { useCanvas } from "./store"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"
import { emptyRunbook, parseRunbook, serializeRunbook } from "./model/types"
import { uiSaveSettled } from "./ui-state"

class RO {
  cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
  }
  observe(el: Element) {
    const r = el.getBoundingClientRect()
    this.cb(
      [
        {
          target: el,
          contentRect: r,
          contentBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
          borderBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
        } as unknown as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver
    )
  }
  unobserve() {}
  disconnect() {}
}
class DM {
  m22 = 1
  constructor(t?: string) {
    const s = t?.match(/scale\(([^)]*)\)/)?.[1]
    this.m22 = s !== undefined ? parseFloat(s) : 1
  }
}
const g = globalThis as Record<string, unknown>
g.ResizeObserver = RO
g.DOMMatrixReadOnly = DM

const TAB = fileTabId("w1", "c.runbook")

// deterministic layout: an element whose subtree contains the collapsed
// marker ("Value:" summary) measures short; everything else tall
beforeAll(() => {
  const rect = (h: number) => ({
    width: 220,
    height: h,
    top: 0,
    left: 0,
    right: 220,
    bottom: h,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
  // content-driven height: an explicit inline height wins (the RF wrapper
  // style), else collapsed summary is short, expanded body tall — mimics
  // real layout so React Flow's measure → dimensions-change path runs
  const heightOf = (el: HTMLElement): number => {
    const inline = parseFloat(el.style.height)
    if (!Number.isNaN(inline)) return inline
    return el.textContent?.includes("Value:") ? 66 : 90
  }
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return rect(heightOf(this as HTMLElement)) as DOMRect
  }
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return heightOf(this)
    },
  })
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get() {
      return 220
    },
  })
})

describe("node collapse", () => {
  it("collapses and expands a data node without an update-depth loop", async () => {
    const doc = emptyRunbook("Collapse")
    doc.nodes = [
      {
        id: "a",
        kind: "tool",
        ref: "sys:data:bool",
        params: { value: false },
        in: [],
        out: [{ id: "value", dtype: "bool" }],
        ui: { x: 0, y: 0, w: 220, h: 90 },
      },
      {
        id: "b",
        kind: "tool",
        ref: "sys:data:int",
        params: { value: 3 },
        in: [],
        out: [{ id: "value", dtype: "int" }],
        // inside the mocked 220×90 viewport — onlyRenderVisibleElements
        // won't mount off-screen nodes
        ui: { x: 20, y: 20 },
      },
    ]

    useCanvas.setState({ docs: {} })
    useWorkbench.setState({
      buffers: { [TAB]: { content: serializeRunbook(doc), etag: "e1" } },
      backups: {},
    })
    usePanes.setState({
      hydrated: false,
      areas: { editor: null, bottom: null },
      panes: {},
      focused: { editor: null, bottom: null },
      drag: null,
    })
    usePanes.getState().hydrate(null)

    const spy = vi.spyOn(console, "error").mockImplementation(() => {})

    const tab = {
      id: TAB,
      kind: "file" as const,
      title: "c.runbook",
      ws: "w1",
      path: "c.runbook",
    }
    const { container } = render(
      createElement(
        "div",
        { style: { width: 800, height: 600 } },
        createElement(CanvasEditor, { tab })
      )
    )
    await waitFor(() => {
      expect(container.querySelector(".react-flow__node")).not.toBeNull()
    })

    const chevron = (nodeId: string) =>
      container.querySelector(
        `.react-flow__node[data-id="${nodeId}"] button[aria-label]`
      ) as HTMLElement
    await waitFor(() => expect(chevron("a")).not.toBeNull())

    // collapse BOTH nodes via real clicks (discrete events flush sync —
    // that's where nested-update loops surface), then expand both
    for (const id of ["a", "b", "a", "b"]) {
      fireEvent.click(chevron(id))
      await new Promise((r) => setTimeout(r, 80))
    }
    // selection followed the clicks without flip-flopping
    expect(useCanvas.getState().docs[TAB].selected).toEqual(["b"])
    await waitFor(() => {
      expect(container.textContent).not.toContain("Value:")
    })

    const crashed = spy.mock.calls.filter(
      (c) =>
        String(c[0]).includes("Maximum update depth") ||
        String(c[0]).includes("[editor] crashed")
    )
    expect(crashed).toEqual([])
    spy.mockRestore()
  })
})


describe("collapse survives closing and reopening the file", () => {
  const structure = (id: string, y: number) => ({
    id,
    kind: "tool" as const,
    ref: "sys:data:structure",
    params: { value: { pdb_id: id === "s1" ? "7AAD" : "1CRN", representation: "cartoon" } },
    in: [],
    out: [{ id: "value", dtype: "structure" }],
    // inside the mocked viewport — offscreen nodes aren't mounted
    ui: { x: 10, y },
  })

  it("two Structure nodes collapsed by real clicks are still collapsed after reopen", async () => {
    const seed = emptyRunbook("Reopen")
    seed.nodes = [structure("s1", 10), structure("s2", 12)]
    const disk = { content: serializeRunbook(seed), etag: "e1", n: 1 }
    readFile.mockReset().mockImplementation(async () => ({
      name: "c.runbook", path: "c.runbook", type: "file", size: disk.content.length,
      mtime: 0, etag: disk.etag, content: disk.content, encoding: "utf-8",
    }))
    writeFile.mockReset().mockImplementation(async (_w: string, _p: string, text: string) => {
      disk.content = text
      disk.etag = `e${++disk.n}`
      return { etag: disk.etag }
    })

    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const openAndRender = async () => {
      useCanvas.setState({ docs: {} })
      useWorkbench.setState({ buffers: {}, backups: {} })
      usePanes.setState({
        hydrated: false, areas: { editor: null, bottom: null }, panes: {},
        focused: { editor: null, bottom: null }, drag: null,
      })
      usePanes.getState().hydrate(null)
      await useWorkbench.getState().openFile("w1", "c.runbook")
      const tab = useWorkbench.getState().getTab(TAB)!
      const r = render(
        createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
      )
      await waitFor(() =>
        expect(r.container.querySelectorAll(".react-flow__node").length).toBeGreaterThan(0)
      )
      return r
    }
    const chevron = (c: HTMLElement, id: string) =>
      c.querySelector(`.react-flow__node[data-id="${id}"] button[aria-label]`) as HTMLElement

    // ── session 1: collapse both
    const first = await openAndRender()
    await waitFor(() => expect(chevron(first.container, "s1")).not.toBeNull())
    expect(first.container.textContent).not.toContain("Value:")
    for (const id of ["s1", "s2"]) {
      fireEvent.click(chevron(first.container, id))
      await new Promise((r) => setTimeout(r, 40))
    }
    await uiSaveSettled(TAB)
    await waitFor(() => expect(first.container.textContent?.match(/Value:/g)).toHaveLength(2))
    const onDisk = parseRunbook(disk.content).nodes
    expect(onDisk.map((n) => n.ui.collapsed)).toEqual([true, true])
    expect(useWorkbench.getState().getTab(TAB)?.dirty).toBeFalsy() // saved quietly

    // ── close everything: unmount, drop the tab and the doc
    first.unmount()
    cleanup()
    useWorkbench.getState().closeFile(TAB)
    useCanvas.getState().dispose(TAB)

    // ── session 2: reopen from disk — still collapsed
    const second = await openAndRender()
    await waitFor(() => expect(second.container.textContent?.match(/Value:/g)).toHaveLength(2))

    // ── and expanding one persists too
    fireEvent.click(chevron(second.container, "s1"))
    await uiSaveSettled(TAB)
    expect(parseRunbook(disk.content).nodes.map((n) => !!n.ui.collapsed)).toEqual([false, true])

    const crashed = spy.mock.calls.filter(
      (c) => String(c[0]).includes("Maximum update depth") || String(c[0]).includes("[editor] crashed")
    )
    expect(crashed).toEqual([])
    spy.mockRestore()
  })
})
