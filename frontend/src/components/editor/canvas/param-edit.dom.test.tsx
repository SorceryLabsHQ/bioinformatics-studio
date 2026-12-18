/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* DOM-level + pure: composite params (list/dict) are dtype-stable. A
 * sys:data:list node must always hold a list — typing bare numbers
 * `15.1, 54.0, 17.1` wraps into the list it obviously is, a lone
 * scalar becomes a one-element list, and malformed JSON refuses
 * (snapping back) rather than flipping the node into a string node.
 * Regression: the fallback "commit the raw text" behavior silently
 * destroyed list dtypes, which is why values never stuck in the
 * datatype nodes. */

import { describe, expect, it, vi } from "vitest"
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

import { act, render } from "@testing-library/react"
import { createElement } from "react"
import { ReactFlow, ReactFlowProvider } from "@xyflow/react"
import { SorceryNode, type FlowNode } from "./flow-node"
import { instantiate, nodeDef } from "./model/registry"
import { useCanvas } from "./store"
import { emptyRunbook } from "./model/types"
import type { RunbookNode } from "./model/types"
import { parseComposite } from "./flow-node-parts"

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

function mountListNode() {
  const def = nodeDef("sys:data:list")
  if (!def) throw new Error("sys:data:list missing from registry")
  const node = { id: "n_list", ...instantiate(def, { x: 0, y: 0 }) } as RunbookNode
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

async function typeAndBlur(el: HTMLTextAreaElement, text: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )!.set!
    setter.call(el, text)
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
  })
  await act(async () => new Promise((r) => setTimeout(r, 50)))
}

const paramValue = () =>
  useCanvas.getState().docs["t"]?.model.nodes.find((n) => n.id === "n_list")
    ?.params?.value

describe("parseComposite — the dtype-stable parse", () => {
  it("strict JSON passes through; scalars wrap into the list being edited", () => {
    expect(parseComposite("[1, 2, 3]", [])).toEqual([1, 2, 3])
    expect(parseComposite('["a","b"]', [])).toEqual(["a", "b"])
    expect(parseComposite("5", [])).toEqual([5])
    expect(parseComposite('"hello"', [])).toEqual(["hello"])
    expect(parseComposite("", [])).toEqual([]) // clearing empties the list
  })

  it("forgives the brackets nobody types", () => {
    expect(parseComposite("15.1, 54.0, 17.1", [])).toEqual([15.1, 54.0, 17.1])
    expect(parseComposite("a, b, c", [])).toEqual(["a", "b", "c"])
    expect(parseComposite("1, two, true", [])).toEqual([1, "two", true])
  })

  it("refuses malformed JSON attempts rather than guessing", () => {
    expect(parseComposite("[1,2,3", [])).toBeUndefined()
    expect(parseComposite("{broken", {})).toBeUndefined()
  })

  it("dict fields stay dicts — scalars and arrays refuse", () => {
    expect(parseComposite('{"k": 1}', {})).toEqual({ k: 1 })
    expect(parseComposite("[1,2]", {})).toBeUndefined()
    expect(parseComposite("5", {})).toBeUndefined()
  })
})

describe("list datatype node editing", () => {
  it("bare numbers commit as a real list and the widget holds its dtype", async () => {
    const { container } = mountListNode()
    const ta = container.querySelector("textarea") as HTMLTextAreaElement
    expect(ta).not.toBeNull()
    await typeAndBlur(ta, "15.1, 54.0, 17.1")
    expect(paramValue()).toEqual([15.1, 54.0, 17.1])
    /* the widget must not flip off its list identity — the textarea
     * stays rather than degrading into a string input */
    expect(container.querySelector("textarea")).not.toBeNull()
  })

  it("malformed JSON refuses and snaps the field back to the true value", async () => {
    const { container } = mountListNode()
    const ta = container.querySelector("textarea") as HTMLTextAreaElement
    await typeAndBlur(ta, "[1,2,3")
    expect(paramValue()).toEqual([]) // untouched — no commit happened
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("[]")
  })
})
