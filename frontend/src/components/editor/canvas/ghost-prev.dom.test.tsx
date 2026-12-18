// @vitest-environment happy-dom
/* predecessor ghosts: drop/click a node → RUNE's reverse scan fires,
 * upstream suggestions mount LEFT of the source wired ghost→node, and
 * accepting materializes the predecessor with the reversed edge */

import { describe, expect, it, vi } from "vitest"
import { render, waitFor, act } from "@testing-library/react"
import { createElement } from "react"

const runeSuggest = vi.fn()
const runePrev = vi.fn()
const runeWiring = vi.fn()
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      readFile: vi.fn(),
      writeFile: vi.fn(),
      setSetting: vi.fn().mockResolvedValue(undefined),
      runeSuggest: (...a: unknown[]) => runeSuggest(...a),
      runePrev: (...a: unknown[]) => runePrev(...a),
      runeWiring: (...a: unknown[]) => runeWiring(...a),
      runeTransition: vi.fn().mockResolvedValue({ ok: true }),
      runeFeedback: vi.fn().mockResolvedValue({ ok: true }),
    },
  }
})
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { info: vi.fn(), success: vi.fn(), error: vi.fn() }),
}))

import { CanvasEditor } from "./canvas-editor"
import { useCanvas, NODE_DRAG_MIME } from "./store"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"
import { emptyRunbook, serializeRunbook } from "./model/types"

class RO {
  cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) { this.cb = cb }
  observe(el: Element) {
    const r = el.getBoundingClientRect()
    this.cb([{ target: el, contentRect: r, contentBoxSize: [{ inlineSize: r.width, blockSize: r.height }], borderBoxSize: [{ inlineSize: r.width, blockSize: r.height }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
  }
  unobserve() {} disconnect() {}
}
class DM { m22 = 1; constructor(t?: string) { const s = t?.match(/scale\(([^)]*)\)/)?.[1]; this.m22 = s !== undefined ? parseFloat(s) : 1 } }
const g = globalThis as Record<string, unknown>
g.ResizeObserver = RO
g.DOMMatrixReadOnly = DM
const TAB = fileTabId("w1", "m.runbook")

function harness() {
  const doc = emptyRunbook("Prev")
  useCanvas.setState({ docs: {} })
  useWorkbench.setState({ buffers: { [TAB]: { content: serializeRunbook(doc), etag: "e1" } }, backups: {} })
  usePanes.setState({ hydrated: false, areas: { editor: null, bottom: null }, panes: {}, focused: { editor: null, bottom: null }, drag: null })
  usePanes.getState().hydrate(null)
  const tab = { id: TAB, kind: "file" as const, title: "m.runbook", ws: "w1", path: "m.runbook" }
  return { tab }
}

describe("predecessor ghosts", () => {
  it("drop fires the reverse scan; prev ghosts mount left wired ghost→node; accept materializes reversed", async () => {
    runeSuggest.mockResolvedValue({ suggestions: [], personalized: false })
    runeWiring.mockResolvedValue({ task: "wiring", pairs: [] })
    /* sys:blueprint:gate has outputs approved/rejected — a plausible
     * predecessor feeding the dropped string node's `value` input…
     * actually sys:data:string has no inputs, so use gate as the DROP
     * target: gate takes an `in` input; the predecessor's approved out
     * feeds it */
    runePrev.mockResolvedValue({
      suggestions: [
        { type: "sys:blueprint:gate", label: "Feeder", score: 2, confidence: 1.0,
          connect: { source_port: "approved", target_port: "in", port_confidence: 1 } },
      ],
      personalized: false,
    })

    const { tab } = harness()
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => { expect(container.querySelector(".react-flow")).not.toBeNull() })
    await new Promise((r) => setTimeout(r, 300))

    // drop a gate node on the canvas
    const pane = container.querySelector(".react-flow")!
    await act(async () => {
      const dt = {
        dataTransfer: {
          getData: (mime: string) =>
            mime === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:blueprint:gate" }) : "",
          types: [NODE_DRAG_MIME],
        },
        clientX: 400, clientY: 300,
        preventDefault: () => {},
      }
      pane.dispatchEvent(new MouseEvent("dragover", { bubbles: true }))
      const ev = new MouseEvent("drop", { bubbles: true }) as unknown as Record<string, unknown>
      Object.assign(ev, dt)
      pane.dispatchEvent(ev as unknown as Event)
    })
    await waitFor(() => { expect(runePrev).toHaveBeenCalled() }, { timeout: 2000 })
    expect(runePrev.mock.calls[0][0].target_type).toBe("sys:blueprint:gate")

    // the predecessor ghost mounts, positioned LEFT of the real node
    await waitFor(() => {
      expect(container.querySelector("[data-id^='ghost-prev-']")).not.toBeNull()
    }, { timeout: 2000 })
    const ghostEl = container.querySelector("[data-id^='ghost-prev-']") as HTMLElement
    const realEl = container.querySelector("[data-id^='n_']") as HTMLElement
    expect(ghostEl).not.toBeNull()
    expect(realEl).not.toBeNull()
    const gx = parseFloat(ghostEl.style.transform.match(/translate\(([-\d.]+)px/)?.[1] ?? "0")
    const rx = parseFloat(realEl.style.transform.match(/translate\(([-\d.]+)px/)?.[1] ?? "0")
    expect(gx).toBeLessThan(rx)

    // accept: the predecessor materializes with edge ghost-node → gate
    const acceptBtn = Array.from(ghostEl.querySelectorAll("button")).find((b) => b.title === "accept suggestion")
    expect(acceptBtn).toBeTruthy()
    await act(async () => { acceptBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
    await new Promise((r) => setTimeout(r, 300))
    const model = useCanvas.getState().docs[TAB]?.model
    const gates = model?.nodes.filter((n) => n.ref === "sys:blueprint:gate" || n.origin === "sys:blueprint:gate") ?? []
    expect(gates.length).toBe(2) // the dropped one + the materialized predecessor
    const edge = model?.edges.find((e) => e.to.endsWith(".in"))
    expect(edge).toBeTruthy()
    // reversed: the NEW node feeds the dropped one, not the other way
    const droppedFirst = gates[0].id
    expect(edge!.from.startsWith(droppedFirst)).toBe(false)
    expect(edge!.to.startsWith(droppedFirst)).toBe(true)
  })
  it("backward arrow chains upstream; accepting a deep ghost materializes the whole path", async () => {
    runeSuggest.mockResolvedValue({ suggestions: [], personalized: false })
    runeWiring.mockResolvedValue({ task: "wiring", pairs: [] })
    /* chain of distinct types: gate ← notebook (path→in) ← router
     * (decision→in) — fan dedupe rightly forbids type repeats */
    runePrev.mockImplementation((body: { target_type: string }) => {
      if (body.target_type === "sys:blueprint:gate")
        return Promise.resolve({
          suggestions: [
            { type: "sys:blueprint:notebook", label: "NB", score: 2, confidence: 1.0,
              connect: { source_port: "path", target_port: "in", port_confidence: 1 } },
          ],
          personalized: false,
        })
      if (body.target_type === "sys:blueprint:notebook")
        return Promise.resolve({
          suggestions: [
            { type: "sys:agent:router", label: "R", score: 2, confidence: 1.0,
              connect: { source_port: "decision", target_port: "in", port_confidence: 1 } },
          ],
          personalized: false,
        })
      return Promise.resolve({ suggestions: [], personalized: false })
    })

    const { tab } = harness()
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => { expect(container.querySelector(".react-flow")).not.toBeNull() })
    await new Promise((r) => setTimeout(r, 300))

    const pane = container.querySelector(".react-flow")!
    await act(async () => {
      const dt = {
        dataTransfer: {
          getData: (mime: string) =>
            mime === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:blueprint:gate" }) : "",
          types: [NODE_DRAG_MIME],
        },
        clientX: 400, clientY: 300,
        preventDefault: () => {},
      }
      pane.dispatchEvent(new MouseEvent("dragover", { bubbles: true }))
      const ev = new MouseEvent("drop", { bubbles: true }) as unknown as Record<string, unknown>
      Object.assign(ev, dt)
      pane.dispatchEvent(ev as unknown as Event)
    })

    // gen1: the notebook ghost mounts left, carrying the backward arrow
    await waitFor(() => {
      expect(container.querySelector("[data-id^='ghost-prev-']")).not.toBeNull()
    }, { timeout: 2000 })
    const gen1 = container.querySelector("[data-id^='ghost-prev-']") as HTMLElement
    const backBtn = Array.from(gen1.querySelectorAll("button")).find((b) =>
      b.title.startsWith("continue upstream")
    )
    expect(backBtn).toBeTruthy()

    /* bubble ordering is directional: on a predecessor ghost the
     * upstream arrow leads the row (leftmost), ahead of accept/reject */
    const bubbleWrap = gen1.querySelector(".-bottom-4") ?? gen1
    const bubbleRow = Array.from(bubbleWrap.querySelectorAll<HTMLButtonElement>(":scope > button, :scope button")).filter((b) =>
      ["accept suggestion", "dismiss suggestion"].includes(b.title) || b.title.startsWith("continue")
    )
    expect(bubbleRow[0].title).toContain("continue upstream")
    expect(bubbleRow[1].title).toBe("accept suggestion")
    expect(bubbleRow[2].title).toBe("dismiss suggestion")

    // click it — the reverse scan fires for the ghost's own type
    await act(async () => { backBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
    await waitFor(() => {
      expect(runePrev.mock.calls.some((c) => c[0].target_type === "sys:blueprint:notebook")).toBe(true)
    }, { timeout: 2000 })

    // gen2: the router ghost mounts further left than gen1
    await waitFor(() => {
      expect(container.querySelector("[data-id^='ghost-prev-ghost-']")).not.toBeNull()
    }, { timeout: 2000 })
    const gen2 = container.querySelector("[data-id^='ghost-prev-ghost-']") as HTMLElement
    const gx1 = parseFloat(gen1.style.transform.match(/translate\(([-\d.]+)px/)?.[1] ?? "0")
    const gx2 = parseFloat(gen2.style.transform.match(/translate\(([-\d.]+)px/)?.[1] ?? "0")
    expect(gx2).toBeLessThan(gx1)

    // accepting the DEEP ghost materializes both nodes with chain wiring
    const acceptBtn = Array.from(gen2.querySelectorAll("button")).find((b) => b.title === "accept suggestion")
    expect(acceptBtn).toBeTruthy()
    await act(async () => { acceptBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
    await new Promise((r) => setTimeout(r, 400))
    const model = useCanvas.getState().docs[TAB]?.model
    const nb = model?.nodes.find((n) => n.ref === "sys:blueprint:notebook")
    const rt = model?.nodes.find((n) => n.ref === "sys:agent:router")
    const gate = model?.nodes.find((n) => n.ref === "sys:blueprint:gate")
    expect(nb).toBeTruthy()
    expect(rt).toBeTruthy()
    /* two hops: notebook → gate.in and router → notebook.in — the whole
     * previewed upstream path lands in one batch */
    const e1 = model?.edges.find((e) => e.to === `${gate!.id}.in`)
    const e2 = model?.edges.find((e) => e.to === `${nb!.id}.in`)
    expect(e1?.from).toBe(`${nb!.id}.path`)
    expect(e2?.from).toBe(`${rt!.id}.decision`)
  })
  it("rejecting a predecessor cascades — the whole upstream branch dies with it", async () => {
    runeSuggest.mockResolvedValue({ suggestions: [], personalized: false })
    runeWiring.mockResolvedValue({ task: "wiring", pairs: [] })
    runePrev.mockImplementation((body: { target_type: string }) => {
      if (body.target_type === "sys:blueprint:gate")
        return Promise.resolve({
          suggestions: [
            { type: "sys:blueprint:notebook", label: "NB", score: 2, confidence: 1.0,
              connect: { source_port: "path", target_port: "in", port_confidence: 1 } },
          ],
          personalized: false,
        })
      if (body.target_type === "sys:blueprint:notebook")
        return Promise.resolve({
          suggestions: [
            { type: "sys:agent:router", label: "R", score: 2, confidence: 1.0,
              connect: { source_port: "decision", target_port: "in", port_confidence: 1 } },
          ],
          personalized: false,
        })
      return Promise.resolve({ suggestions: [], personalized: false })
    })

    const { tab } = harness()
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )
    await waitFor(() => { expect(container.querySelector(".react-flow")).not.toBeNull() })
    await new Promise((r) => setTimeout(r, 300))

    const pane = container.querySelector(".react-flow")!
    await act(async () => {
      const dt = {
        dataTransfer: {
          getData: (mime: string) =>
            mime === NODE_DRAG_MIME ? JSON.stringify({ ref: "sys:blueprint:gate" }) : "",
          types: [NODE_DRAG_MIME],
        },
        clientX: 400, clientY: 300,
        preventDefault: () => {},
      }
      pane.dispatchEvent(new MouseEvent("dragover", { bubbles: true }))
      const ev = new MouseEvent("drop", { bubbles: true }) as unknown as Record<string, unknown>
      Object.assign(ev, dt)
      pane.dispatchEvent(ev as unknown as Event)
    })

    // build the two-generation chain: notebook gen1, then router gen2
    await waitFor(() => {
      expect(container.querySelector("[data-id^='ghost-prev-']")).not.toBeNull()
    }, { timeout: 2000 })
    const gen1 = container.querySelector("[data-id^='ghost-prev-']") as HTMLElement
    const backBtn = Array.from(gen1.querySelectorAll("button")).find((b) =>
      b.title.startsWith("continue upstream")
    )
    await act(async () => { backBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
    await waitFor(() => {
      expect(container.querySelector("[data-id^='ghost-prev-ghost-']")).not.toBeNull()
    }, { timeout: 2000 })

    // reject the gen1 notebook — the gen2 router must die with it
    const rejectBtn = Array.from(gen1.querySelectorAll("button")).find((b) => b.title === "dismiss suggestion")
    expect(rejectBtn).toBeTruthy()
    await act(async () => { rejectBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
    await new Promise((r) => setTimeout(r, 300))
    expect(container.querySelector("[data-id^='ghost-prev-']")).toBeNull()
    expect(container.querySelector("[data-id^='ghost-prev-ghost-']")).toBeNull()
  })
})

