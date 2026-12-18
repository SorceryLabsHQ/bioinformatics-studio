/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Language stripes — Bio parity: every python script/pack node wears a
 * violet-striped header, every R amber, every shell sky; a custom
 * node without a language still gets the neutral custom stripe.
 * System data/blueprint nodes keep their own accents. */

import { describe, expect, it, vi, beforeAll } from "vitest"
import { render, waitFor, cleanup } from "@testing-library/react"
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
import {
  LANG_STRIPES,
  CUSTOM_STRIPE,
  DATA_ACCENTS,
} from "./model/dtypes"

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

const TAB = fileTabId("w1", "s.runbook")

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

/* the header is the first child of the node card — the div carrying
 * the pattern-textured backgroundImage */
const headerStyle = (container: HTMLElement, id: string) => {
  const node = container.querySelector(
    `.react-flow__node[data-id="${id}"]`
  ) as HTMLElement
  const header = node?.querySelector(
    ".border-b"
  ) as HTMLElement
  return header?.style.backgroundImage ?? ""
}

async function mount(nodes: object[]) {
  cleanup()
  const doc = emptyRunbook("Stripes")
  doc.nodes = nodes as never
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
    id: TAB, kind: "file" as const, title: "s.runbook",
    ws: "w1", path: "s.runbook",
  }
  const { container } = render(
    createElement("div", { style: { width: 1200, height: 600 } },
      createElement(CanvasEditor, { tab }))
  )
  await waitFor(() => {
    expect(container.querySelector(".react-flow__node")).not.toBeNull()
  })
  return container
}

const script = (id: string, ref: string, extra: object = {}) => ({
  id, kind: "script", ref, params: { code: "x=1" },
  in: [], out: [{ id: "out", dtype: "any" }],
  ui: { x: 0, y: 0, w: 220, h: 90 }, ...extra,
})

describe("language stripes", () => {
  it("python / r / bash scripts wear their language color", async () => {
    const container = await mount([
      script("py", "sys:script:python"),
      script("r", "sys:script:r"),
      script("sh", "sys:script:bash"),
    ])
    await waitFor(() =>
      expect(headerStyle(container, "py")).toContain(LANG_STRIPES.python))
    expect(headerStyle(container, "r")).toContain(LANG_STRIPES.r)
    expect(headerStyle(container, "sh")).toContain(LANG_STRIPES.bash)
  })

  it("custom pack node stripes by language, no language → neutral", async () => {
    const container = await mount([
      script("pk", "sys:script:python", {
        ref: "custom:node_x",
        language: "python",
        params: { code: "def f(): pass", function_name: "f" },
      }),
      script("bare", "custom:node_y", {
        params: { code: "x=1", function_name: "f" },
      }),
    ])
    await waitFor(() =>
      expect(headerStyle(container, "pk")).toContain(LANG_STRIPES.python))
    expect(headerStyle(container, "bare")).toContain(CUSTOM_STRIPE)
  })

  it("data nodes keep their dtype accent — no language stripe", async () => {
    const container = await mount([
      {
        id: "d", kind: "tool", ref: "sys:data:string",
        params: { value: "x" }, in: [],
        out: [{ id: "value", dtype: "string" }],
        ui: { x: 0, y: 0, w: 220, h: 90 },
      },
    ])
    await waitFor(() =>
      expect(headerStyle(container, "d")).toContain(DATA_ACCENTS.string.base))
  })
})
