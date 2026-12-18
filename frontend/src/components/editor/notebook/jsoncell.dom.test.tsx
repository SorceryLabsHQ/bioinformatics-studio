/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* A table cell holding a complete JSON object/array gets a corner
 * {} widget that appends a pretty-printed preview inside the same
 * cell — plain text and truncated JSON cells stay icon-free. */

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@testing-library/react"
import { EditorContent, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { nbkExtensions } from "./extensions"
import { cellJsonValue } from "./cell-json"

vi.mock("@/components/editor/canvas/viewers/ngl-viewer", () => ({
  NGLViewer: () => null,
  workspaceFileUrl: () => (p: string) => `/raw/${p}`,
}))
vi.mock("@/components/editor/canvas/viewers/higlass-viewer", () => ({
  HiGlassViewer: () => null,
}))

const cell = (text: string, header = false) => ({
  type: header ? "tableHeader" : "tableCell",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

const doc = (jsonText: string, headerText: string) => ({
  type: "doc",
  content: [{
    type: "table",
    content: [
      { type: "tableRow", content: [cell("k", true), cell(headerText, true)] },
      { type: "tableRow", content: [cell("plain text"), cell(jsonText)] },
    ],
  }],
})

function Harness({ content }: { content: any }) {
  const ed = useEditor({
    extensions: [StarterKit, ...nbkExtensions()],
    content,
  })
  return <EditorContent editor={ed} />
}

const flush = () => new Promise((r) => setTimeout(r, 30))

describe("cellJsonValue", () => {
  it("detects complete objects/arrays, rejects the rest", () => {
    expect(cellJsonValue('{"a":1}')).toEqual({ a: 1 })
    expect(cellJsonValue('[1, 2]')).toEqual([1, 2])
    expect(cellJsonValue('  {"a": 1}  ')).toEqual({ a: 1 })
    expect(cellJsonValue("plain text")).toBeNull()
    expect(cellJsonValue('{"a": 1')).toBeNull()       // truncated
    expect(cellJsonValue("3.14")).toBeNull()          // scalar
    expect(cellJsonValue('"x"')).toBeNull()           // string
    expect(cellJsonValue("")).toBeNull()
  })
})

describe("JsonCellView", () => {
  it("shows the toggle only on JSON cells and pretty-prints on click", async () => {
    const { container } = render(
      <Harness content={doc('{"alogp":1.31,"hba":3}', "props")} />,
    )
    await flush()

    const toggles = container.querySelectorAll(".nbk-jsoncell-toggle")
    expect(toggles).toHaveLength(1)
    expect(container.querySelector(".nbk-jsoncell-pretty")).toBeNull()

    fireEvent.click(toggles[0])
    await flush()
    const pretty = container.querySelector(".nbk-jsoncell-pretty")
    expect(pretty?.textContent).toContain('"alogp": 1.31')
    expect(pretty?.textContent).toContain("\n")
    // raw text is still in the doc — nothing was rewritten
    const tds = [...container.querySelectorAll("td")]
    expect(tds.map((t) => t.textContent).join()).toContain("alogp")
    expect(tds.map((t) => t.textContent).join()).toContain("plain text")

    fireEvent.click(container.querySelector(".nbk-jsoncell-toggle")!)
    await flush()
    expect(container.querySelector(".nbk-jsoncell-pretty")).toBeNull()
  })

  it("ignores cells whose JSON is truncated mid-string", async () => {
    const { container } = render(
      <Harness content={doc('{"alogp":1.31,"hba"', "props")} />,
    )
    await flush()
    expect(container.querySelectorAll(".nbk-jsoncell-toggle")).toHaveLength(0)
  })
})
