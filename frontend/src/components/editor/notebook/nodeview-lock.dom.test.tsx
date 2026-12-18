/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Structure blocks lock by default: the viewer area carries
 * pointer-events-none so a stray scroll/drag can't rotate the model,
 * and the header lock button toggles the persisted `locked` attr. */

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { EditorContent, useEditor } from "@tiptap/react"
import type { Editor } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import { nbkExtensions } from "./extensions"

// NGLViewer mounts WebGL — stub the whole module for this test
vi.mock("@/components/editor/canvas/viewers/ngl-viewer", () => ({
  NGLViewer: () => null,
  workspaceFileUrl: () => (p: string) => `/raw/${p}`,
}))
vi.mock("@/components/editor/canvas/viewers/higlass-viewer", () => ({
  HiGlassViewer: () => null,
}))

const spec = {
  __ngl__: true,
  structures: [{ pdb_id: "1CRN", file_type: "pdb", representation: "cartoon" }],
}

let ed: Editor | null = null

function Harness({ content }: { content: any }) {
  ed = useEditor({
    extensions: [StarterKit, ...nbkExtensions()],
    content: { type: "doc", content: [content] },
  })
  return <EditorContent editor={ed} />
}

const flush = () => new Promise((r) => setTimeout(r, 30))
const structure = (): any =>
  ed!.getJSON().content!.find((n: any) => n.type === "nbkStructure")!
const viewer = () =>
  ed!.view.dom.parentElement!.querySelector<HTMLElement>("[data-node-view-wrapper] .p-1")

describe("nbkStructure viewer lock", () => {
  it("blocks pointer events by default; unlock persists the attr", async () => {
    render(<Harness content={{ type: "nbkStructure", attrs: { spec } }} />)
    await flush()

    // default: locked → the viewer can't receive drag/wheel
    expect(structure().attrs.locked).toBe(true)
    expect(viewer()).toBeTruthy()
    expect(viewer()!.className).toContain("pointer-events-none")

    // unlock via the real interaction path — mousedown lands on the svg
    // icon, which must not become the drag start for PM's node dragging
    const lockBtn = screen.getByTitle(/^View locked/)
    const svg = lockBtn.querySelector("svg")!
    expect(svg.getAttribute("class")).toContain("pointer-events-none")
    fireEvent.mouseDown(svg)
    fireEvent.mouseUp(svg)
    fireEvent.click(lockBtn)
    await flush()
    expect(structure().attrs.locked).toBe(false)
    expect(viewer()!.className).not.toContain("pointer-events-none")

    // relock
    fireEvent.click(screen.getByTitle(/^Lock the view/))
    await flush()
    expect(structure().attrs.locked).toBe(true)
    expect(viewer()!.className).toContain("pointer-events-none")
  })

  it("a saved locked:false block opens unlocked", async () => {
    render(<Harness content={{ type: "nbkStructure", attrs: { spec, locked: false } }} />)
    await flush()
    expect(viewer()!.className).not.toContain("pointer-events-none")
    expect(screen.getByTitle(/^Lock the view/)).toBeTruthy()
  })
})
