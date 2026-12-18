/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Repro: mounting the real CanvasEditor end-to-end — ingest → ReactFlow
 * mount → node render. Catches first-mount crashes the unit tests miss. */

import { describe, expect, it, vi } from "vitest"
import { render, waitFor } from "@testing-library/react"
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

const TAB = fileTabId("w1", "m.runbook")

describe("CanvasEditor first mount", () => {
  it("mounts without crashing the error boundary", async () => {
    const doc = emptyRunbook("Mount")
    doc.nodes = [
      {
        id: "a",
        kind: "tool",
        ref: "sys:file:fastq",
        params: {},
        in: [],
        out: [{ id: "file", dtype: "file:fastq" }],
        ui: { x: 0, y: 0 },
      },
      {
        id: "b",
        kind: "tool",
        ref: "sys:io:write",
        params: {},
        in: [{ id: "data", dtype: "any" }],
        out: [],
        ui: { x: 300, y: 0 },
      },
    ]
    doc.edges = [{ id: "e1", from: "a.file", to: "b.data" }]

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
    const errors: unknown[] = []
    spy.mock.calls.forEach((c) => errors.push(c))

    const tab = {
      id: TAB,
      kind: "file" as const,
      title: "m.runbook",
      ws: "w1",
      path: "m.runbook",
    }
    const { container } = render(
      createElement("div", { style: { width: 800, height: 600 } }, createElement(CanvasEditor, { tab }))
    )

    await waitFor(() => {
      expect(container.querySelector(".react-flow__node")).not.toBeNull()
    })

    const crashed = spy.mock.calls.filter((c) =>
      String(c[0]).includes("[editor] crashed") || String(c[0]).includes("Error")
    )
    expect(crashed).toEqual([])
    expect(container.querySelectorAll(".react-flow__node").length).toBe(2)
    spy.mockRestore()
  })
})
