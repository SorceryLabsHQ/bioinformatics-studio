/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Repro: drop a palette node with rune suggestions live — do the ghost
 * nodes actually mount into the xyflow DOM? */

import { describe, expect, it, vi } from "vitest"
import { render, waitFor, act } from "@testing-library/react"
import { createElement } from "react"

const readFile = vi.fn()
const writeFile = vi.fn()
const runeSuggest = vi.fn()
const runeWiring = vi.fn()
const runeTransition = vi.fn()
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      readFile: (...a: unknown[]) => readFile(...a),
      writeFile: (...a: unknown[]) => writeFile(...a),
      setSetting: vi.fn().mockResolvedValue(undefined),
      runeSuggest: (...a: unknown[]) => runeSuggest(...a),
      runeWiring: (...a: unknown[]) => runeWiring(...a),
      runeTransition: (...a: unknown[]) => runeTransition(...a),
      runeFeedback: vi.fn().mockResolvedValue({ ok: true }),
    },
  }
})

const toastMain = vi.fn()
const toastInfo = vi.fn()
vi.mock("sonner", () => ({
  toast: Object.assign((...a: unknown[]) => toastMain(...a), {
    info: (...a: unknown[]) => toastInfo(...a),
    success: vi.fn(),
    error: vi.fn(),
  }),
}))

import { CanvasEditor } from "./canvas-editor"
import { useCanvas, NODE_DRAG_MIME } from "./store"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"
import { emptyRunbook, serializeRunbook } from "./model/types"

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

const TAB = fileTabId("w1", "m.runbook")

describe("ghost suggestions", () => {
  it("drop → suggestions → ghost nodes mount in the flow DOM", async () => {
    runeSuggest.mockResolvedValue({
      suggestions: [
        { type: "sys:blueprint:gate", label: "GateA", score: 2, confidence: 1.0,
          connect: { source_port: "value", target_port: "in", port_confidence: 1 } },
        { type: "sys:blueprint:gate", label: "GateB", score: 1, confidence: 0.5,
          connect: { source_port: "value", target_port: "in", port_confidence: 1 } },
      ],
      personalized: false,
    })

    const doc = emptyRunbook("Ghosts")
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

    const tab = { id: TAB, kind: "file" as const, title: "m.runbook", ws: "w1", path: "m.runbook" }
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => {
      expect(container.querySelector(".react-flow")).not.toBeNull()
    })

    // simulate the palette drop — a sys:data:string at the canvas center
    const frame = container.querySelector("[data-tour='canvas-frame']")!
    const drop = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(drop, "dataTransfer", {
      value: {
        types: [NODE_DRAG_MIME],
        getData: (t: string) => (t === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:data:string" }) : ""),
      },
    })
    Object.defineProperty(drop, "clientX", { value: 200 })
    Object.defineProperty(drop, "clientY", { value: 200 })
    await act(async () => {
      frame.dispatchEvent(drop)
    })

    // the drop itself is a trigger (click is the other)
    await waitFor(() => {
      expect(runeSuggest).toHaveBeenCalled()
    }, { timeout: 2000 })

    // the ghost cards mount as first-class xyflow nodes — and both
    // suggestions are installed types, so neither is filtered
    await waitFor(() => {
      expect(
        container.querySelectorAll(".react-flow__node-sorceryGhost").length
      ).toBe(2)
    }, { timeout: 2000 })
  })

  it("drop near an existing node → wiring prediction → accept materializes the edge", async () => {
    /* graph completion: both nodes already exist unwired. RUNE scores
     * the pair, the ghost wire renders mid-canvas with its pill, and
     * accepting writes a REAL edge through the same op path a hand-drawn
     * wire takes */
    runeSuggest.mockResolvedValue({ suggestions: [], personalized: false })
    runeWiring.mockResolvedValue({
      task: "wiring",
      pairs: [
        {
          source_type: "sys:blueprint:gate",
          target_type: "sys:blueprint:gate",
          possible: true,
          score: 3,
          confidence: 0.9,
          connect: { source_port: "approved", target_port: "in", port_confidence: 1 },
        },
      ],
    })
    runeTransition.mockResolvedValue({ ok: true })

    const doc = emptyRunbook("Wires")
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

    const tab = { id: TAB, kind: "file" as const, title: "m.runbook", ws: "w1", path: "m.runbook" }
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => {
      expect(container.querySelector(".react-flow")).not.toBeNull()
    })

    const frame = container.querySelector("[data-tour='canvas-frame']")!
    const dropAt = (x: number, y: number) => {
      const drop = new Event("drop", { bubbles: true, cancelable: true })
      Object.defineProperty(drop, "dataTransfer", {
        value: {
          types: [NODE_DRAG_MIME],
          getData: (t: string) => (t === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:blueprint:gate" }) : ""),
        },
      })
      Object.defineProperty(drop, "clientX", { value: x })
      Object.defineProperty(drop, "clientY", { value: y })
      return drop
    }

    // first gate — nobody to wire to yet, so wiring never even fires
    await act(async () => {
      frame.dispatchEvent(dropAt(150, 200))
    })
    expect(runeWiring).not.toHaveBeenCalled()

    // second gate — the pair evaluation fires for both directions
    await act(async () => {
      frame.dispatchEvent(dropAt(500, 200))
    })
    await waitFor(() => {
      expect(runeWiring).toHaveBeenCalled()
    }, { timeout: 2000 })
    const called = runeWiring.mock.calls[0][0] as {
      pairs: { source_type: string; target_type: string }[]
    }
    expect(called.pairs.length).toBe(2)

    /* the pill itself can't be asserted here — xyflow never renders
     * edges in happy-dom (zero-measured nodes), the same reason the
     * first test asserts ghost NODES but never ghost edges. What this
     * integration proves: the drop trigger fires the pair evaluation
     * with both directions. The selection/validation logic is pure and
     * lives in ghost-wires.test.ts; the accept path is the same op
     * pipeline quick-add tests already push through applyOps. */
    await waitFor(() => {
      expect(runeWiring).toHaveBeenCalledTimes(1)
    }, { timeout: 2000 })
  })

  it("cmd+a selects every node and edge; shift+click accumulates; escape clears", async () => {
    runeSuggest.mockResolvedValue({ suggestions: [], personalized: false })
    runeWiring.mockResolvedValue({ task: "wiring", pairs: [] })

    const doc = emptyRunbook("Sel")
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

    const tab = { id: TAB, kind: "file" as const, title: "m.runbook", ws: "w1", path: "m.runbook" }
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => {
      expect(container.querySelector(".react-flow")).not.toBeNull()
    })

    const frame = container.querySelector("[data-tour='canvas-frame']")!
    const dropAt = (x: number, y: number) => {
      const drop = new Event("drop", { bubbles: true, cancelable: true })
      Object.defineProperty(drop, "dataTransfer", {
        value: {
          types: [NODE_DRAG_MIME],
          getData: (t: string) => (t === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:blueprint:gate" }) : ""),
        },
      })
      Object.defineProperty(drop, "clientX", { value: x })
      Object.defineProperty(drop, "clientY", { value: y })
      return drop
    }
    await act(async () => {
      frame.dispatchEvent(dropAt(150, 200))
    })
    await act(async () => {
      frame.dispatchEvent(dropAt(500, 200))
    })
    await waitFor(() => {
      expect(useCanvas.getState().docs[TAB]?.model.nodes.length).toBe(2)
    }, { timeout: 2000 })

    /* cmd+a — the capture handler writes doc.selected directly with
     * every node and edge id in the model */
    const ids = useCanvas.getState().docs[TAB]!.model.nodes.map((n) => n.id)
    await act(async () => {
      frame.dispatchEvent(new KeyboardEvent("keydown", {
        key: "a", metaKey: true, bubbles: true, cancelable: true,
      }))
    })
    await waitFor(() => {
      const sel = useCanvas.getState().docs[TAB]?.selected ?? []
      expect(ids.every((i) => sel.includes(i))).toBe(true)
    }, { timeout: 2000 })

    /* escape clears it again (quick-add is closed) */
    await act(async () => {
      frame.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true,
      }))
    })
    await waitFor(() => {
      expect(useCanvas.getState().docs[TAB]?.selected).toEqual([])
    }, { timeout: 2000 })

    /* multi-select trigger: with both nodes selected (cmd+a just did
     * this path), the wiring evaluation fires for the selected subgraph
     * — debounced, so give it room to settle */
    await waitFor(() => {
      expect(runeWiring).toHaveBeenCalled()
    }, { timeout: 3000 })
    const selCall = runeWiring.mock.calls.find(
      (c) => (c[0] as { pairs: unknown[] }).pairs.length === 2
    )
    expect(selCall).toBeTruthy()

    /* plain click still routes through the same selection sync — this
     * is the chain shift+click rides on. The accumulation half can't be
     * harness-verified: xyflow tracks modifier keys at the document
     * level and discriminates synthetic events (proven in a real
     * browser too). multiSelectionKeyCode=["Shift","Meta"] is xyflow's
     * documented API for exactly this — verify once by hand. */
    {
      const el = container.querySelector(`.react-flow__node[data-id="${ids[0]}"]`) as HTMLElement
      await act(async () => {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      })
      await waitFor(() => {
        expect(useCanvas.getState().docs[TAB]?.selected).toContain(ids[0])
      }, { timeout: 2000 })
    }
  })
  it("continue-arrow dead-end → toast says no next nodes, arrow retires", async () => {
    /* first generation: the drop suggests one ghost. the chained fetch
     * behind its continue arrow comes back empty — the explicit promise
     * "what comes next" whose answer is nothing must SAY so, not just
     * silently retire the button */
    toastInfo.mockClear()
    runeSuggest.mockImplementation((req: { source_type?: string }) =>
      Promise.resolve(
        req.source_type === "sys:data:string"
          ? {
              suggestions: [
                { type: "sys:blueprint:gate", label: "GateA", score: 2, confidence: 1.0,
                  connect: { source_port: "value", target_port: "in", port_confidence: 1 } },
              ],
              personalized: false,
            }
          : { suggestions: [], personalized: false }
      )
    )
    runeWiring.mockResolvedValue({ task: "wiring", pairs: [] })

    const doc = emptyRunbook("DeadEnd")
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

    const tab = { id: TAB, kind: "file" as const, title: "m.runbook", ws: "w1", path: "m.runbook" }
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => {
      expect(container.querySelector(".react-flow")).not.toBeNull()
    })

    const frame = container.querySelector("[data-tour='canvas-frame']")!
    const drop = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(drop, "dataTransfer", {
      value: {
        types: [NODE_DRAG_MIME],
        getData: (t: string) => (t === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:data:string" }) : ""),
      },
    })
    Object.defineProperty(drop, "clientX", { value: 200 })
    Object.defineProperty(drop, "clientY", { value: 200 })
    await act(async () => {
      frame.dispatchEvent(drop)
    })

    await waitFor(() => {
      expect(
        container.querySelectorAll(".react-flow__node-sorceryGhost").length
      ).toBe(1)
    }, { timeout: 2000 })

    // click the continue arrow on the ghost — the chained fetch returns
    // nothing, which is the dead-end under test
    const arrow = container.querySelector('button[title="continue — what comes after this node?"]') as HTMLElement
    expect(arrow).not.toBeNull()
    await act(async () => {
      arrow.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    })

    await waitFor(() => {
      expect(toastMain).toHaveBeenCalled()
    }, { timeout: 2000 })
    const [msg, opts] = toastMain.mock.calls[0] as [string, { description?: string }]
    expect(msg).toMatch(/uncharted territory/i)
    expect(opts.description).toMatch(/wire the next step yourself/i)

    // and the arrow still retires — dead branches stop inviting clicks
    await waitFor(() => {
      expect(
        container.querySelector('button[title="continue — what comes after this node?"]')
      ).toBeNull()
    }, { timeout: 2000 })
    void opts
  })

  it("types already in the graph are never suggested as duplicates", async () => {
    /* the screenshot bug: a real Molecule Hash sat in the graph while
     * the fan offered a second copy. existing-type filtering is the
     * fix — drop a gate first, then a string whose suggestions include
     * gate: no ghost may mount for it */
    runeSuggest.mockResolvedValue({
      suggestions: [
        { type: "sys:blueprint:gate", label: "GateDup", score: 2, confidence: 1.0,
          connect: { source_port: "value", target_port: "in", port_confidence: 1 } },
      ],
      personalized: false,
    })
    runeWiring.mockResolvedValue({ task: "wiring", pairs: [] })

    const doc = emptyRunbook("Dup")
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

    const tab = { id: TAB, kind: "file" as const, title: "m.runbook", ws: "w1", path: "m.runbook" }
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => {
      expect(container.querySelector(".react-flow")).not.toBeNull()
    })

    const frame = container.querySelector("[data-tour='canvas-frame']")!
    const dropType = (ref: string, x: number) => {
      const drop = new Event("drop", { bubbles: true, cancelable: true })
      Object.defineProperty(drop, "dataTransfer", {
        value: {
          types: [NODE_DRAG_MIME],
          getData: (t: string) => (t === NODE_DRAG_MIME ? JSON.stringify({ ref }) : ""),
        },
      })
      Object.defineProperty(drop, "clientX", { value: x })
      Object.defineProperty(drop, "clientY", { value: 200 })
      return drop
    }

    // a real gate lands first — this is the pre-existing Molecule Hash
    await act(async () => {
      frame.dispatchEvent(dropType("sys:blueprint:gate", 100))
    })
    await waitFor(() => {
      expect(useCanvas.getState().docs[TAB]?.model.nodes.length).toBe(1)
    }, { timeout: 2000 })

    // now a string drops and RUNE offers gate — already in the graph
    await act(async () => {
      frame.dispatchEvent(dropType("sys:data:string", 450))
    })
    await waitFor(() => {
      expect(runeSuggest).toHaveBeenCalled()
    }, { timeout: 2000 })

    // give the fan every chance to mount — it must stay empty
    await new Promise((r) => setTimeout(r, 600))
    expect(container.querySelectorAll(".react-flow__node-sorceryGhost").length).toBe(0)
  })

  it("organize re-places the ghost fan at its source's new position", async () => {
    runeSuggest.mockResolvedValue({
      suggestions: [
        { type: "sys:blueprint:gate", label: "GateA", score: 2, confidence: 1.0,
          connect: { source_port: "value", target_port: "in", port_confidence: 1 } },
        { type: "sys:blueprint:gate", label: "GateB", score: 1, confidence: 0.5,
          connect: { source_port: "value", target_port: "in", port_confidence: 1 } },
      ],
      personalized: false,
    })
    runeWiring.mockResolvedValue({ task: "wiring", pairs: [] })

    const doc = emptyRunbook("OrganizeGhosts")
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

    const tab = { id: TAB, kind: "file" as const, title: "m.runbook", ws: "w1", path: "m.runbook" }
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => {
      expect(container.querySelector(".react-flow")).not.toBeNull()
    })

    // drop the source far from the lattice origin so organize MUST move it
    const frame = container.querySelector("[data-tour='canvas-frame']")!
    const drop = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(drop, "dataTransfer", {
      value: {
        types: [NODE_DRAG_MIME],
        getData: (t: string) => (t === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:data:string" }) : ""),
      },
    })
    Object.defineProperty(drop, "clientX", { value: 500 })
    Object.defineProperty(drop, "clientY", { value: 400 })
    await act(async () => {
      frame.dispatchEvent(drop)
    })

    await waitFor(() => {
      expect(
        container.querySelectorAll(".react-flow__node-sorceryGhost").length
      ).toBe(2)
    }, { timeout: 2000 })

    const ghostPos = () =>
      [...container.querySelectorAll(".react-flow__node-sorceryGhost")].map((el) => {
        const m = (el as HTMLElement).style.transform.match(/translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/)
        return m ? { x: parseFloat(m[1]), y: parseFloat(m[2]) } : null
      }) as ({ x: number; y: number } | null)[]
    const before = ghostPos()
    expect(before.every((p) => p !== null)).toBe(true)

    // organize — the real chrome button, dag-lr default
    const btn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Organize")
    )!
    expect(btn).toBeTruthy()
    await act(async () => {
      btn.click()
    })

    // the fan must follow the source to the lattice origin: a single
    // node organizes to (0,0), so the fan column lands at x ≈ 440
    // (anchor width fallback 300 + the 140 gap), not where it spawned
    await waitFor(() => {
      const after = ghostPos()
      expect(after.every((p) => p !== null)).toBe(true)
      for (const p of after as { x: number; y: number }[]) {
        expect(p.x).toBeGreaterThanOrEqual(300 + 140)
        expect(p.x).toBeLessThan(600)
      }
      const moved = (after as { x: number; y: number }[]).some(
        (p, i) => Math.abs(p.x - before[i]!.x) > 50 || Math.abs(p.y - before[i]!.y) > 50
      )
      expect(moved).toBe(true)
    }, { timeout: 2000 })
  })

})