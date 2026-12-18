/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Quick-add end-to-end: mounts a real ReactFlow with real SorceryNodes
 * plus the production hook + menu, then drives the pointer gesture
 * xyflow reports as a dropped connection — press a socket, release on
 * open canvas. Verifies the bubble opens at the drop point, the pick
 * commits add_node+add_edge through `apply`, drops ON a handle don't
 * open it, and custom defs stream in from the injected fetch. */

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { ReactFlow, ReactFlowProvider } from "@xyflow/react"
import { SorceryNode, type FlowNode } from "./flow-node"
import { QuickAddMenu } from "./quick-add"
import { useQuickAdd } from "./use-quick-add"
import { instantiate, nodeDef } from "./model/registry"
import { applyOps, type GraphOp } from "./model/ops"
import { setCustomNodes } from "./model/custom"
import type { CustomNodeEntry } from "@/lib/api"
import { emptyRunbook } from "./model/types"

/* ---- jsdom/happy-dom API stubs xyflow needs (same as connect.dom.test) ---- */

class ResizeObserverStub {
  static instances: ResizeObserverStub[] = []
  cb: ResizeObserverCallback
  targets: Element[] = []
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
    ResizeObserverStub.instances.push(this)
  }
  observe(el: Element) {
    this.targets.push(el)
    ResizeObserverStub.fire(this, el)
  }
  unobserve(el: Element) {
    this.targets = this.targets.filter((t) => t !== el)
  }
  disconnect() {
    this.targets = []
  }
  static fire(inst: ResizeObserverStub, t: Element) {
    const rect = t.getBoundingClientRect()
    inst.cb(
      [
        {
          target: t,
          contentRect: rect,
          contentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
          borderBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
        } as unknown as ResizeObserverEntry,
      ],
      inst as unknown as ResizeObserver
    )
  }
  static flush() {
    for (const inst of ResizeObserverStub.instances)
      for (const t of inst.targets) ResizeObserverStub.fire(inst, t)
  }
}

class DOMMatrixReadOnlyStub {
  m22: number
  constructor(transform?: string) {
    const scale = transform?.match(/scale\(([^)]*)\)/)?.[1]
    this.m22 = scale !== undefined ? parseFloat(scale) : 1
  }
}

const NODE_RECTS: Record<string, { x: number; y: number; w: number; h: number }> = {
  n_a: { x: 0, y: 0, w: 200, h: 60 },
  n_b: { x: 300, y: 0, w: 200, h: 60 },
}

function rect(x: number, y: number, w: number, h: number): DOMRect {
  return {
    x, y, width: w, height: h,
    top: y, left: x, right: x + w, bottom: y + h,
    toJSON: () => ({}),
  } as DOMRect
}

function installStubs() {
  const g = globalThis as Record<string, unknown>
  g.ResizeObserver = ResizeObserverStub
  g.DOMMatrixReadOnly = DOMMatrixReadOnlyStub

  Element.prototype.getBoundingClientRect = function (this: Element) {
    const cls = this.classList
    if (cls?.contains("react-flow__handle")) {
      const nodeId = this.getAttribute("data-nodeid") ?? ""
      const pos = this.getAttribute("data-handlepos")
      const n = NODE_RECTS[nodeId] ?? { x: 0, y: 0, w: 200, h: 60 }
      const hx = pos === "left" ? n.x - 4 : n.x + n.w - 4
      return rect(hx, n.y + 26, 8, 8)
    }
    if (cls?.contains("react-flow__node")) {
      const n = NODE_RECTS[this.getAttribute("data-id") ?? ""]
      if (n) return rect(n.x, n.y, n.w, n.h)
    }
    if (cls?.contains("react-flow")) return rect(0, 0, 800, 600)
    return rect(0, 0, parseFloat((this as HTMLElement).style?.width ?? "0") || 0, 0)
  }

  Object.defineProperties(HTMLElement.prototype, {
    offsetHeight: {
      configurable: true,
      get(this: HTMLElement) {
        const cls = this.classList
        if (cls?.contains("react-flow__handle")) return 8
        if (cls?.contains("react-flow__node")) return 60
        return parseFloat(this.style.height) || 600
      },
    },
    offsetWidth: {
      configurable: true,
      get(this: HTMLElement) {
        const cls = this.classList
        if (cls?.contains("react-flow__handle")) return 8
        if (cls?.contains("react-flow__node")) return 200
        return parseFloat(this.style.width) || 800
      },
    },
  })
  if (!SVGSVGElement.prototype.getBBox) {
    SVGSVGElement.prototype.getBBox = () =>
      ({ x: 0, y: 0, width: 0, height: 0 }) as DOMRect
  }
}

installStubs()

afterEach(() => {
  cleanup()
  // the hook writes fetched defs into the shared CUSTOM registry —
  // leave it empty so other suites aren't polluted
  setCustomNodes([])
})

/* ---- fixture: FASTA source at (0,0), Write Output sink at (300,0) ---- */

const CUSTOM_ENTRY: CustomNodeEntry = {
  node_id: "hub_upper",
  ref: "custom:hub_upper",
  runtime_ref: "sys:script:python",
  title: "Shout",
  function_name: "shout",
  language: "python",
  description: "uppercases a string",
  kind: "script",
  params: {},
  env: {},
  in: [{ id: "value", dtype: "string" }],
  out: [{ id: "shouted", dtype: "string" }],
  pack: "rdkit",
}

function flowNodes(): FlowNode[] {
  const a = { ...instantiate(nodeDef("sys:data:string")!, { x: 0, y: 0 }), id: "n_a" }
  const b = { ...instantiate(nodeDef("sys:io:write")!, { x: 300, y: 0 }), id: "n_b" }
  return [a, b].map((n) => ({
    id: n.id,
    type: "sorcery" as const,
    position: { x: n.ui.x, y: n.ui.y },
    data: { node: n, tabId: "t1", agent: false },
  }))
}

const model = (() => {
  const res = applyOps(
    emptyRunbook("t"),
    flowNodes().map((n): GraphOp => ({ op: "add_node", node: n.data.node }))
  )
  return res.model
})()

/** The production composition — hook + menu mounted exactly like
 * CanvasInner wires them (fetch injected so no real backend is hit). */
function Harness({
  apply,
  fetchCustom = () => Promise.resolve({ nodes: [] as CustomNodeEntry[] }),
  searchFiles,
}: {
  apply: (ops: GraphOp[]) => void
  fetchCustom?: () => Promise<{ nodes: CustomNodeEntry[] }>
  searchFiles?: (q: string) => Promise<{ path: string; name: string; type: string }[]>
}) {
  const qa = useQuickAdd(model, apply, fetchCustom, searchFiles)
  /* expose the same surface canvas-editor wires: Shift+A → openAt */
  ;(globalThis as Record<string, unknown>).__qa = qa
  return createElement(
    "div",
    { style: { width: 800, height: 600 } },
    createElement(ReactFlow, {
      nodes: flowNodes(),
      edges: [],
      nodeTypes: { sorcery: SorceryNode },
      onConnectEnd: qa.onConnectEnd,
      connectionRadius: 30,
    }),
    qa.open &&
      createElement(QuickAddMenu, {
        x: qa.open.x,
        y: qa.open.y,
        items: qa.items,
        loading: qa.loading,
        files: qa.files,
        filesLoading: qa.filesLoading,
        onQueryChange: qa.onQueryChange,
        dir: qa.open.from?.dir,
        onSelect: qa.select,
        onClose: qa.close,
      })
  )
}

function mount(opts?: Parameters<typeof Harness>[0]) {
  const apply = opts?.apply ?? vi.fn()
  return render(
    createElement(
      ReactFlowProvider,
      null,
      createElement(Harness, {
        apply,
        fetchCustom: opts?.fetchCustom,
        searchFiles: opts?.searchFiles,
      })
    )
  )
}

/** press a socket, drag, release — the connection-end xyflow reports. */
async function dragOff(
  container: HTMLElement,
  opts: { fromHandle: string; fromNode: string; to: { x: number; y: number } }
) {
  const handle = container.querySelector(
    `.react-flow__handle[data-handleid="${opts.fromHandle}"][data-nodeid="${opts.fromNode}"]`
  ) as HTMLElement
  fireEvent.mouseDown(handle, { button: 0, clientX: 198, clientY: 30 })
  fireEvent.mouseMove(document, { clientX: opts.to.x, clientY: opts.to.y })
  fireEvent.mouseUp(document, { clientX: opts.to.x, clientY: opts.to.y })
}

describe("quick-add gesture — edge dropped on empty canvas", () => {
  it("opens the picker at the drop point when a drag ends off-socket", async () => {
    const apply = vi.fn()
    const { container } = mount({ apply })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    await dragOff(container, { fromHandle: "value", fromNode: "n_a", to: { x: 600, y: 400 } })

    await waitFor(() =>
      expect(container.querySelector("input[placeholder='Search nodes — @ to add a file']")).not.toBeNull()
    )
    // no ops — the gesture alone commits nothing
    expect(apply).not.toHaveBeenCalled()
  })

  it("picking a def commits add_node + add_edge through apply, wired to the dragged socket", async () => {
    const apply = vi.fn()
    const { container } = mount({ apply })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    await dragOff(container, { fromHandle: "value", fromNode: "n_a", to: { x: 600, y: 400 } })
    const menu = await waitFor(() => {
      const m = container.querySelector(".fixed.z-50")
      expect(m).not.toBeNull()
      return m as HTMLElement
    })

    const row = [...menu.querySelectorAll("button")].find(
      (b) => b.textContent?.includes("Write Output")
    )!
    fireEvent.click(row)

    expect(apply).toHaveBeenCalledOnce()
    const ops = apply.mock.calls[0][0] as GraphOp[]
    expect(ops[0].op).toBe("add_node")
    expect(ops[1].op).toBe("add_edge")
    const addNode = ops[0] as Extract<GraphOp, { op: "add_node" }>
    const addEdge = ops[1] as Extract<GraphOp, { op: "add_edge" }>
    const newId = addNode.node.id as string
    // output of n_a (string) → first compatible input on the new node (data/any)
    expect(addEdge).toMatchObject({ from: "n_a.value", to: `${newId}.data` })
    // and the menu closed
    await waitFor(() =>
      expect(container.querySelector(".fixed.z-50")).toBeNull()
    )
  })

  it("a drop ON a handle is a connect attempt — the picker stays closed", async () => {
    const apply = vi.fn()
    const { container } = mount({ apply })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    // n_b's "data" input sits at (296,30) in the fake layout
    await dragOff(container, { fromHandle: "value", fromNode: "n_a", to: { x: 296, y: 30 } })
    // let every effect settle, then assert no bubble mounted
    await act(() => Promise.resolve())
    expect(container.querySelector("input[placeholder='Search nodes — @ to add a file']")).toBeNull()
  })

  it("offers custom defs once the fetch resolves", async () => {
    const apply = vi.fn()
    const { container } = mount({
      apply,
      fetchCustom: () => Promise.resolve({ nodes: [CUSTOM_ENTRY] }),
    })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    await dragOff(container, { fromHandle: "value", fromNode: "n_a", to: { x: 600, y: 400 } })
    await waitFor(() => {
      const m = container.querySelector(".fixed.z-50")
      expect(m).not.toBeNull()
      expect(m!.textContent).toContain("Shout")
    })
  })

  it("escape closes the bubble without committing anything", async () => {
    const apply = vi.fn()
    const { container } = mount({ apply })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    await dragOff(container, { fromHandle: "value", fromNode: "n_a", to: { x: 600, y: 400 } })
    const input = (await waitFor(() =>
      container.querySelector("input[placeholder='Search nodes — @ to add a file']")
    )) as HTMLInputElement
    fireEvent.keyDown(input, { key: "Escape" })
    await waitFor(() =>
      expect(container.querySelector(".fixed.z-50")).toBeNull()
    )
    expect(apply).not.toHaveBeenCalled()
  })
})

describe("bare quick-add — Shift+A opens the same menu without a drag", () => {
  it("openAt spawns the picker; a pick commits add_node with NO edge", async () => {
    const apply = vi.fn()
    const { container } = mount({ apply })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    const qa = (globalThis as Record<string, unknown>).__qa as ReturnType<
      typeof useQuickAdd
    >
    act(() => qa.openAt(400, 300))

    const menu = await waitFor(() => {
      const m = container.querySelector(".fixed.z-50")
      expect(m).not.toBeNull()
      return m as HTMLElement
    })
    // bare spawn — no socket to wire, the footer says so
    expect(menu.textContent).toContain("Enter to add node")
    expect(menu.textContent).not.toContain("wire")

    const row = [...menu.querySelectorAll("button")].find(
      (b) => b.textContent?.includes("Write Output")
    )!
    fireEvent.click(row)

    expect(apply).toHaveBeenCalledOnce()
    const ops = apply.mock.calls[0][0] as GraphOp[]
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe("add_node")
  })
})

describe("quick-add @ file mode — workspace files as nodes", () => {
  const HITS = [
    { path: "data/alpha.pdb", name: "alpha.pdb", type: "file" },
    { path: "data/notes", name: "notes", type: "directory" },
  ]

  it("'@pdb' searches the workspace and the pick spawns a typed file node", async () => {
    const apply = vi.fn()
    const searchFiles = vi.fn(async (q: string) => (q === "pdb" ? HITS : []))
    const { container } = mount({ apply, searchFiles })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    const qa = (globalThis as Record<string, unknown>).__qa as ReturnType<
      typeof useQuickAdd
    >
    act(() => qa.openAt(400, 300))
    const input = (await waitFor(() =>
      container.querySelector(".fixed.z-50 input")
    )) as HTMLInputElement

    fireEvent.change(input, { target: { value: "@pdb" } })
    const menu = await waitFor(() => {
      const m = container.querySelector(".fixed.z-50")!
      expect(m.textContent).toContain("alpha.pdb")
      return m as HTMLElement
    })
    expect(searchFiles).toHaveBeenCalledWith("pdb")

    fireEvent.click([...menu.querySelectorAll("button")].find(
      (b) => b.textContent?.includes("alpha.pdb")
    )!)

    const ops = apply.mock.calls[0][0] as GraphOp[]
    const addNode = ops[0] as Extract<GraphOp, { op: "add_node" }>
    // file hit → String node, path in its value param
    expect(addNode.node.ref).toBe("sys:data:string")
    expect(addNode.node.params?.value).toBe("data/alpha.pdb")
    expect(ops).toHaveLength(1) // bare spawn — no edge
  })

  it("a directory hit becomes a String node carrying the path", async () => {
    const apply = vi.fn()
    const searchFiles = vi.fn(async () => HITS)
    const { container } = mount({ apply, searchFiles })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()
    const qa = (globalThis as Record<string, unknown>).__qa as ReturnType<
      typeof useQuickAdd
    >
    act(() => qa.openAt(400, 300))
    const input = (await waitFor(() =>
      container.querySelector(".fixed.z-50 input")
    )) as HTMLInputElement
    fireEvent.change(input, { target: { value: "@x" } })
    const menu = await waitFor(() => {
      const m = container.querySelector(".fixed.z-50")!
      expect(m.textContent).toContain("notes")
      return m as HTMLElement
    })
    fireEvent.click([...menu.querySelectorAll("button")].find(
      (b) => b.textContent?.includes("notes")
    )!)
    const ops = apply.mock.calls[0][0] as GraphOp[]
    const addNode = ops[0] as Extract<GraphOp, { op: "add_node" }>
    expect(addNode.node.ref).toBe("sys:data:string")
    expect(addNode.node.params?.value).toBe("data/notes")
  })

  it("a file pick off a dragged INPUT edge wires the file output forward", async () => {
    const apply = vi.fn()
    const searchFiles = vi.fn(async () => HITS)
    const { container } = mount({ apply, searchFiles })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    // drag off n_b's `data` INPUT → the picked node's output should
    // wire INTO it (file:pdb satisfies the `any` dtype)
    await dragOff(container, { fromHandle: "data", fromNode: "n_b", to: { x: 600, y: 400 } })
    const input = (await waitFor(() =>
      container.querySelector(".fixed.z-50 input")
    )) as HTMLInputElement
    fireEvent.change(input, { target: { value: "@pdb" } })
    const menu = await waitFor(() => {
      const m = container.querySelector(".fixed.z-50")!
      expect(m.textContent).toContain("alpha.pdb")
      return m as HTMLElement
    })
    fireEvent.click([...menu.querySelectorAll("button")].find(
      (b) => b.textContent?.includes("alpha.pdb")
    )!)

    const ops = apply.mock.calls[0][0] as GraphOp[]
    expect(ops).toHaveLength(2)
    expect(ops[1]).toEqual({
      op: "add_edge",
      from: `${(ops[0] as Extract<GraphOp, { op: "add_node" }>).node.id}.value`,
      to: "n_b.data",
    })
  })

  it("keeps the last hits visible (dimmed) while the next search flies — no spinner blanking", async () => {
    /* the glitch: every keystroke swapped the result list for a spinner.
     * The next search must leave the stale rows rendered until its hits
     * land, exactly like VS Code quick-open. */
    let resolveSecond: ((h: typeof HITS) => void) | null = null
    const searchFiles = vi.fn((q: string) =>
      q === "a"
        ? Promise.resolve(HITS)
        : new Promise<typeof HITS>((r) => {
            resolveSecond = r
          })
    )
    const { container } = mount({ apply: vi.fn(), searchFiles })
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    const qa = (globalThis as Record<string, unknown>).__qa as ReturnType<
      typeof useQuickAdd
    >
    act(() => qa.openAt(400, 300))
    const input = (await waitFor(() =>
      container.querySelector(".fixed.z-50 input")
    )) as HTMLInputElement

    // first search resolves → rows render
    fireEvent.change(input, { target: { value: "@a" } })
    await waitFor(() => {
      expect(container.querySelector(".fixed.z-50")!.textContent).toContain(
        "alpha.pdb"
      )
    })

    // second keystroke → pending search: stale rows stay, no spinner row
    fireEvent.change(input, { target: { value: "@ab" } })
    await waitFor(() => expect(searchFiles).toHaveBeenCalledWith("ab"))
    const menu = container.querySelector(".fixed.z-50")!
    expect(menu.textContent).toContain("alpha.pdb")
    expect(menu.textContent).not.toContain("Searching files…")

    resolveSecond!([])
    await waitFor(() =>
      expect(menu.textContent).not.toContain("alpha.pdb")
    )
  })

  it("a fresh searchFiles prop does NOT re-fire the in-flight query", async () => {
    /* the other half of the glitch: canvas passed an inline lambda, so
     * every re-render produced a new searchFiles → new onQueryChange →
     * the menu's effect re-ran the search. The hook reads searchFiles
     * through a ref now; re-renders must not spawn extra searches. */
    const first = vi.fn(async () => HITS)
    const second = vi.fn(async () => HITS)
    const { container, rerender } = render(
      createElement(
        ReactFlowProvider,
        null,
        createElement(Harness, { apply: vi.fn(), searchFiles: first })
      )
    )
    await waitFor(() =>
      expect(container.querySelector(".react-flow__handle")).not.toBeNull()
    )
    ResizeObserverStub.flush()

    const qa = (globalThis as Record<string, unknown>).__qa as ReturnType<
      typeof useQuickAdd
    >
    act(() => qa.openAt(400, 300))
    const input = (await waitFor(() =>
      container.querySelector(".fixed.z-50 input")
    )) as HTMLInputElement
    fireEvent.change(input, { target: { value: "@a" } })
    await waitFor(() => expect(first).toHaveBeenCalledTimes(1))

    // the canvas re-renders with a brand-new lambda — no new search
    rerender(
      createElement(
        ReactFlowProvider,
        null,
        createElement(Harness, { apply: vi.fn(), searchFiles: second })
      )
    )
    await act(() => new Promise((r) => setTimeout(r, 250))) // > debounce
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })
})
