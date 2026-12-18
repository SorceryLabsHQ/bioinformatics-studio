/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Data cards (fileTable, nbkNodeOutput, queryBlock, sequenceBlock) patch
 * their node view's ignoreMutation so a DOM selection inside stays
 * native — PM must NOT turn it into a whole-node selection. Other
 * atom cards keep the default (selection re-reads → NodeSelection). */

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@testing-library/react"
import { EditorContent, useEditor } from "@tiptap/react"
import type { Editor } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import { nbkExtensions } from "./extensions"

vi.mock("@/components/editor/canvas/viewers/ngl-viewer", () => ({
  NGLViewer: () => null,
  workspaceFileUrl: () => (p: string) => `/raw/${p}`,
}))
vi.mock("@/components/editor/canvas/viewers/higlass-viewer", () => ({
  HiGlassViewer: () => null,
}))

let ed: Editor | null = null

function Harness({ content }: { content: any }) {
  ed = useEditor({
    extensions: [StarterKit, ...nbkExtensions()],
    content: { type: "doc", content: [content] },
  })
  return <EditorContent editor={ed} />
}

const flush = () => new Promise((r) => setTimeout(r, 30))

function cardDesc(dom: Element) {
  const desc = (dom as any).pmViewDesc ?? (ed!.view as any).docView.nearestDesc(dom)
  return desc
}

const selMut = (el: Element) => ({ type: "selection", target: el }) as any

describe("freeSelect node views", () => {
  it("fileTable ignores selection mutations inside the card", async () => {
    const { container } = render(
      <Harness content={{ type: "fileTable", attrs: { src: "x.csv" } }} />,
    )
    await flush()
    const el = container.querySelector("[data-node-view-wrapper]")!
    expect(el).toBeTruthy()
    expect(cardDesc(el).ignoreMutation(selMut(el))).toBe(true)
  })

  it("nbkNodeOutput, queryBlock, sequenceBlock, nbkStructure behave the same", async () => {
    /* nbkStructure in particular: the PDB-id input in its header only
     * holds focus if PM stops re-reading selections inside the card */
    for (const type of ["nbkNodeOutput", "queryBlock", "sequenceBlock", "nbkStructure"]) {
      const { container, unmount } = render(
        <Harness content={{ type, attrs: {} }} />,
      )
      await flush()
      const el = container.querySelector("[data-node-view-wrapper]")!
      expect(cardDesc(el).ignoreMutation(selMut(el)), type).toBe(true)
      unmount()
    }
  })

  it("a non-data card (nbkImage) still re-reads selection → NodeSelection", async () => {
    const { container } = render(
      <Harness content={{ type: "nbkImage", attrs: { src: "x.png" } }} />,
    )
    await flush()
    const el = container.querySelector("[data-node-view-wrapper]")!
    expect(cardDesc(el).ignoreMutation(selMut(el))).toBe(false)
  })
})

describe("CellJson toggle inside a card", () => {
  it("clicking the TextWrap button toggles the pretty view", async () => {
    const snapshot = [
      {
        port: "rows",
        dtype: "json",
        bytes: 10,
        artifact_id: "a1",
        value: [{ id: 1, meta: '{"alogp": 1.31, "rings": 2}' }],
      },
    ]
    const { container } = render(
      <Harness
        content={{
          type: "nbkNodeOutput",
          attrs: { ws: "w", path: "p.rb", node_id: "n1", mode: "snapshot", snapshot },
        }}
      />,
    )
    await flush()
    const btn = container.querySelector<HTMLButtonElement>('button[title="Pretty-print JSON"]')
    expect(btn).toBeTruthy()
    fireEvent.click(btn!)
    await flush()
    /* the cell text itself turns pretty — no separate boxed view */
    const pretty = container.querySelector(".whitespace-pre-wrap")
    expect(pretty?.textContent).toContain('"alogp": 1.31')
    fireEvent.click(container.querySelector('button[title="Back to compact text"]')!)
    await flush()
    expect(container.querySelector(".whitespace-pre-wrap")).toBeFalsy()
  })
})

describe("NoDragRegions dragstart guard", () => {
  const snapshot = [
    { port: "rows", dtype: "json", bytes: 10, artifact_id: "a1",
      value: [{ id: 1 }] },
  ]
  const mount = () => render(
    <Harness
      content={{
        type: "nbkNodeOutput",
        attrs: { ws: "w", path: "p.rb", node_id: "n1", mode: "snapshot", snapshot },
      }}
    />,
  )
  const card = (c: HTMLElement) => c.querySelector("[data-drag-handle]")!

  it("dragstart is cancelled when the press began inside data-nodrag", async () => {
    const { container } = mount()
    await flush()
    const region = container.querySelector("[data-nodrag]")!
    fireEvent.mouseDown(region.firstElementChild ?? region)
    const ev = new Event("dragstart", { bubbles: true, cancelable: true })
    card(container).dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
  })

  it("dragstart survives when the press began on the card itself", async () => {
    const { container } = mount()
    await flush()
    fireEvent.mouseDown(card(container))
    const ev = new Event("dragstart", { bubbles: true, cancelable: true })
    card(container).dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
  })
})
