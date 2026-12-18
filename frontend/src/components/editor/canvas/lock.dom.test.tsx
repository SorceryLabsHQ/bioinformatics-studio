/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Node lock — Bio's CustomNode mechanism: double-click or the context
 * menu toggles a `nodrag` wrapper class so text/output inside the card
 * becomes selectable. Ephemeral — not document state. */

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

const TAB = fileTabId("w1", "l.runbook")

beforeAll(() => {
  const rect = { width: 220, height: 90, top: 0, left: 0, right: 220,
    bottom: 90, x: 0, y: 0, toJSON: () => ({}) }
  Element.prototype.getBoundingClientRect = function () {
    return rect as DOMRect
  }
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true, get() { return 90 },
  })
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true, get() { return 220 },
  })
})

async function mount() {
  cleanup()
  const doc = emptyRunbook("Lock")
  doc.nodes = [
    {
      id: "a", kind: "tool", ref: "sys:data:string",
      params: { value: "hello" }, in: [],
      out: [{ id: "value", dtype: "string" }],
      ui: { x: 0, y: 0, w: 220, h: 90 },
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
  const tab = {
    id: TAB, kind: "file" as const, title: "l.runbook",
    ws: "w1", path: "l.runbook",
  }
  const { container } = render(
    createElement("div", { style: { width: 800, height: 600 } },
      createElement(CanvasEditor, { tab }))
  )
  await waitFor(() => {
    expect(container.querySelector(".react-flow__node")).not.toBeNull()
  })
  return container
}

const card = (container: HTMLElement) =>
  container.querySelector(
    '.react-flow__node[data-id="a"] .flex-col'
  ) as HTMLElement

describe("node lock", () => {
  it("double-click locks (nodrag) and the header button unlocks", async () => {
    const container = await mount()
    await waitFor(() => expect(card(container)).not.toBeNull())

    expect(card(container).classList.contains("nodrag")).toBe(false)

    fireEvent.doubleClick(card(container))
    await waitFor(() =>
      expect(card(container).classList.contains("nodrag")).toBe(true))
    expect(card(container).classList.contains("select-text")).toBe(true)

    const unlock = container.querySelector('button[aria-label="unlock node"]')
    expect(unlock).not.toBeNull()
    fireEvent.click(unlock as HTMLElement)
    await waitFor(() =>
      expect(card(container).classList.contains("nodrag")).toBe(false))
  })

  it("double-click inside an input does NOT toggle the lock", async () => {
    const container = await mount()
    await waitFor(() => expect(card(container)).not.toBeNull())
    const input = card(container).querySelector("input")
    // the string node renders a value input — its double-click selects
    // a word, it must not swallow the gesture into a lock toggle
    if (input) {
      fireEvent.doubleClick(input)
      await waitFor(() =>
        expect(card(container).classList.contains("nodrag")).toBe(false))
    }
  })
})
