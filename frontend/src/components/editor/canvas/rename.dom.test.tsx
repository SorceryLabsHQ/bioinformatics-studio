/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* DOM-level: double-clicking a node's title swaps it for an inline
 * input that commits a `set_label` op (undoable, serializes into
 * node.label); Escape cancels without touching the model, and an
 * empty value clears the label back to the def title. */

import { describe, expect, it, vi, beforeEach } from "vitest"
vi.mock("@/lib/editor-bridge", () => ({
  saveTab: vi.fn().mockResolvedValue(undefined),
  forceSaveTab: vi.fn().mockResolvedValue(undefined),
  registerEditorActions: vi.fn().mockReturnValue(() => {}),
  registerEditorKind: vi.fn(),
}))
vi.mock("@/lib/monaco-setup", () => ({
  monaco: {
    editor: {
      create: () => ({ dispose() {}, updateOptions() {}, layout() {} }),
      setTheme: () => {},
    },
  },
  defineSorceryTheme: () => {},
  sorceryThemeName: () => "sorcery-dark",
  languageFor: () => "python",
}))

import { fireEvent, render, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { ReactFlow, ReactFlowProvider } from "@xyflow/react"
import { SorceryNode, type FlowNode } from "./flow-node"
import { instantiate, nodeDef } from "./model/registry"
import { useCanvas } from "./store"
import { emptyRunbook } from "./model/types"
import type { RunbookNode } from "./model/types"

class ResizeObserverStub {
  cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
class DOMMatrixReadOnlyStub {
  m22 = 1
}
;(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub
;(globalThis as Record<string, unknown>).DOMMatrixReadOnly =
  DOMMatrixReadOnlyStub

let instSeq = 0
const inst = (...args: Parameters<typeof instantiate>): RunbookNode =>
  ({ id: `n_${++instSeq}`, ...instantiate(...args) })

function mountNode(node: RunbookNode) {
  const doc = { ...emptyRunbook("t.runbook"), nodes: [node], edges: [] }
  useCanvas.setState({ docs: {} })
  useCanvas.getState().ingest("t", JSON.stringify(doc))
  const flow: FlowNode = {
    id: node.id,
    type: "sorcery",
    position: { x: 0, y: 0 },
    data: { node, tabId: "t" },
  }
  return render(
    createElement(
      ReactFlowProvider,
      null,
      createElement(ReactFlow, {
        nodes: [flow],
        nodeTypes: { sorcery: SorceryNode },
      })
    )
  )
}


const titleSpan = (container: HTMLElement) => {
  const nodeEl = container.querySelector(".react-flow__node")
  const el = nodeEl?.querySelector('span[title*="rename"]')
  if (!el) throw new Error("title span not found")
  return el as HTMLElement
}

const label = (id: string) =>
  useCanvas
    .getState()
    .docs["t"].model.nodes.find((n) => n.id === id)?.label

beforeEach(() => {
  instSeq = 0
})

describe("node rename", () => {
  it("double-click swaps the title for an input; Enter commits set_label", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node").length).toBeGreaterThanOrEqual(1)
    )
    fireEvent.doubleClick(titleSpan(container))
    const input = container.querySelector(
      'input[aria-label^="rename "]',
    ) as HTMLInputElement
    expect(input).toBeTruthy()
    fireEvent.change(input, { target: { value: "my prep step" } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.blur(input)
    await waitFor(() => expect(label(node.id)).toBe("my prep step"))
  })

  it("Escape cancels — the model label never changes", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node").length).toBeGreaterThanOrEqual(1)
    )
    fireEvent.doubleClick(titleSpan(container))
    const input = container.querySelector(
      'input[aria-label^="rename "]',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: "nope" } })
    fireEvent.keyDown(input, { key: "Escape" })
    fireEvent.blur(input)
    await waitFor(() => expect(label(node.id)).toBeUndefined())
  })

  it("empty value clears a custom label back to the def title", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    node.label = "old name"
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    fireEvent.doubleClick(titleSpan(container))
    const input = container.querySelector(
      'input[aria-label^="rename "]',
    ) as HTMLInputElement
    expect(input.defaultValue).toBe("old name")
    fireEvent.change(input, { target: { value: "" } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.blur(input)
    await waitFor(() => expect(label(node.id)).toBeUndefined())
  })
})
