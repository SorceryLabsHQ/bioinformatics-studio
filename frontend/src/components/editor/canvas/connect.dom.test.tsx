/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* DOM-level connection smoke test: mounts real SorceryNodes inside a real
 * ReactFlow and drives the pointer gesture xyflow uses to make edges.
 * Verifies handle registration, connection start, validity checking and
 * the onConnect payload our adapter relies on. */

import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { ReactFlow, ReactFlowProvider, useReactFlow } from "@xyflow/react"
import { SorceryNode, type FlowNode } from "./flow-node"
import { instantiate, nodeDef } from "./model/registry"
import { checkEdge } from "./model/validate"
import { emptyRunbook } from "./model/types"

/* ---- jsdom/happy-dom API stubs xyflow needs (per xyflow testing guide) ---- */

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
    // happy-dom has no layout loop — fire one entry so xyflow's
    // updateNodeInternals measures handleBounds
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

/* A consistent fake layout: node n_a at (0,0), n_b at (300,0), each
 * 200×60. Handles get 8×8 rects glued to their node's edge so the
 * connection-radius math resolves exactly like a real layout. */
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

const model = emptyRunbook("t")

describe("xyflow connection plumbing", () => {
  it("registers handles with ids, types and connectable classes", async () => {
    const nodes = flowNodes()
    const { container } = render(
      createElement(
        ReactFlowProvider,
        null,
        createElement(
          "div",
          { style: { width: 800, height: 600 } },
          createElement(ReactFlow, {
            nodes,
            edges: [],
            nodeTypes: { sorcery: SorceryNode },
          })
        )
      )
    )

    await waitFor(() => {
      expect(container.querySelectorAll(".react-flow__handle").length).toBeGreaterThan(0)
    })

    const src = container.querySelector(
      `.react-flow__handle.source[data-handleid="value"][data-nodeid="${nodes[0].id}"]`
    )
    const tgt = container.querySelector(
      `.react-flow__handle.target[data-handleid="data"][data-nodeid="${nodes[1].id}"]`
    )
    expect(src).not.toBeNull()
    expect(tgt).not.toBeNull()
    expect(src!.classList.contains("connectable")).toBe(true)
    expect(tgt!.classList.contains("connectable")).toBe(true)
    expect(tgt!.classList.contains("connectableend")).toBe(true)
  })

  it("fires onConnect with node.port handles after a pointer drag", async () => {
    model.nodes = flowNodes().map((n) => n.data.node)
    const nodes = flowNodes()
    const onConnect = vi.fn()
    const onConnectStart = vi.fn()
    let rfApi: {
      getInternalNode?: (id: string) => unknown
      updateNodeInternals?: (id: string) => void
    } | null = null
    function Probe() {
      rfApi = useReactFlow() as unknown as typeof rfApi
      return null
    }
    const isValid = vi.fn(
      (c: { source: string; sourceHandle?: string | null; target: string; targetHandle?: string | null }) =>
        checkEdge(
          model,
          `${c.source}.${c.sourceHandle}`,
          `${c.target}.${c.targetHandle}`
        ) === null
    )

    const { container } = render(
      createElement(
        ReactFlowProvider,
        null,
        createElement(
          "div",
          { style: { width: 800, height: 600 } },
          createElement(
            ReactFlow,
            {
              nodes,
              edges: [],
              nodeTypes: { sorcery: SorceryNode },
              onConnect,
              onConnectStart,
              isValidConnection: isValid,
            },
            createElement(Probe)
          )
        )
      )
    )

    await waitFor(() => {
      expect(
        container.querySelector(`.react-flow__handle.source[data-handleid="value"]`)
      ).not.toBeNull()
    })

    const src = container.querySelector(
      `.react-flow__handle.source[data-handleid="value"]`
    ) as HTMLElement

    // the ResizeObserver stub never fires, so handles aren't measured into
    // nodeLookup — nudge internals like the xyflow testing guide does
    act(() => {
      nodes.forEach((n) => rfApi?.updateNodeInternals?.(n.id))
    })

    ResizeObserverStub.flush()
    await waitFor(() => {
      const i = rfApi?.getInternalNode?.(nodes[0].id) as
        | { internals?: { handleBounds?: { source?: unknown[] } } }
        | undefined
      expect(i?.internals?.handleBounds?.source?.length).toBeGreaterThan(0)
    })

    // pointer gesture: press on the source handle (React onMouseDown),
    // move onto n_b's "data" target handle (probed bounds resolve it to
    // (296,30) in client coords), release — XYHandle listens for
    // mousemove/mouseup on the document.
    fireEvent.mouseDown(src, { button: 0, clientX: 198, clientY: 30 })
    fireEvent.mouseMove(document, { clientX: 296, clientY: 30 })
    fireEvent.mouseUp(document, { clientX: 296, clientY: 30 })

    expect(onConnectStart).toHaveBeenCalledOnce()
    expect(isValid).toHaveBeenCalled()

    await waitFor(() => {
      expect(onConnect).toHaveBeenCalled()
    })

    const conn = onConnect.mock.calls[0][0] as {
      source: string
      sourceHandle: string
      target: string
      targetHandle: string
    }
    expect(conn.source).toBe(nodes[0].id)
    expect(conn.sourceHandle).toBe("value")
    expect(conn.target).toBe(nodes[1].id)
    expect(conn.targetHandle).toBe("data")
  })
})
