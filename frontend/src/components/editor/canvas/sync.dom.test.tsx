/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Repro: a remote fileSync "edit" arriving while a canvas doc is mounted
 * — the mirror writes backups[id] → liveText changes → ingest runs.
 * Guards against a noteEdit↔broadcast↔ingest render/update loop. */

import { describe, expect, it, vi } from "vitest"
import { render, waitFor, act } from "@testing-library/react"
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

function doc(label = "Mount") {
  const d = emptyRunbook(label)
  d.nodes = [
    {
      id: "a",
      kind: "tool",
      ref: "sys:file:fastq",
      params: {},
      in: [],
      out: [{ id: "file", dtype: "file:fastq" }],
      ui: { x: 0, y: 0 },
    },
  ]
  return d
}

describe("canvas cross-window sync", () => {
  it("remote edit mirrors without an update loop", async () => {
    useCanvas.setState({ docs: {} })
    useWorkbench.setState({
      buffers: { [TAB]: { content: serializeRunbook(doc()), etag: "e1" } },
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
    // canvas reads dirty via the tab — register it like a real open file
    usePanes.getState().openTab("editor", {
      id: TAB,
      kind: "file",
      title: "m.runbook",
      ws: "w1",
      path: "m.runbook",
    })

    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const tab = {
      id: TAB,
      kind: "file" as const,
      title: "m.runbook",
      ws: "w1",
      path: "m.runbook",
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

    // a remote window's keystroke — happy-dom delivers to sibling channel
    const remoteText = serializeRunbook(doc("Remote"))
    await act(async () => {
      new BroadcastChannel("sorcery:file-buffers").postMessage({
        t: "edit",
        id: TAB,
        text: remoteText,
      })
      // let the channel deliver + React settle
      await new Promise((r) => setTimeout(r, 50))
    })
    await new Promise((r) => setTimeout(r, 100))

    const looped = spy.mock.calls.filter((c) =>
      String(c[0]).includes("Maximum update depth")
    )
    expect(looped).toEqual([])
    // the mirror landed: canvas doc text = remote text, tab went dirty
    expect(useCanvas.getState().docs[TAB]?.text).toBe(remoteText)
    expect(useWorkbench.getState().backups[TAB]).toBe(remoteText)
    spy.mockRestore()
  })
})
