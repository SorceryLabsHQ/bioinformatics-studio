/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Share-as-spell editor schema — notebookBodyMd output (tables, task
 * lists, …) must survive setContent(markdown) → getMarkdown(). The
 * spell body is markdown end to end, so anything the schema can't
 * represent silently drops out of the published manuscript. */

import { describe, expect, it } from "vitest"
import { Editor } from "@tiptap/core"
import { SPELL_EXTENSIONS } from "./share-spell-dialog"
import { notebookBodyMd } from "../editor/notebook/exportMd"

function roundTrip(doc: unknown): string {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: SPELL_EXTENSIONS,
  })
  const md = notebookBodyMd(doc)
  editor.commands.setContent(md, { contentType: "markdown" })
  const out = editor.getMarkdown()
  editor.destroy()
  return out
}

const text = (t: string) => ({ type: "text", text: t })
const para = (...ts: string[]) => ({
  type: "paragraph",
  content: ts.map(text),
})

describe("share-spell markdown round-trip", () => {
  it("keeps a notebook table as a markdown table", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [text("Summary")] },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [para("Source")] },
                { type: "tableHeader", content: [para("What landed")] },
              ],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [para("Ensembl")] },
                { type: "tableCell", content: [para("genes")] },
              ],
            },
          ],
        },
      ],
    }
    const out = roundTrip(doc)
    expect(out).toContain("| Source")
    expect(out).toContain("| Ensembl")
    expect(out).toContain("What landed")
    expect(out).toContain("## Summary")
  })

  it("keeps task-list checkboxes", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: true },
              content: [para("done")],
            },
            {
              type: "taskItem",
              attrs: { checked: false },
              content: [para("todo")],
            },
          ],
        },
      ],
    }
    const out = roundTrip(doc)
    expect(out).toMatch(/\[[xX]\] done/)
    expect(out).toContain("[ ] todo")
  })

  it("keeps headings, marks and code blocks", () => {
    const doc = {
      type: "doc",
      content: [
        para("plain"),
        {
          type: "paragraph",
          content: [
            text("bold "),
            { type: "text", text: "strike", marks: [{ type: "strike" }] },
          ],
        },
        {
          type: "codeBlock",
          content: [text("SELECT * FROM t")],
        },
      ],
    }
    const out = roundTrip(doc)
    expect(out).toContain("plain")
    expect(out).toContain("~~strike~~")
    expect(out).toContain("SELECT * FROM t")
  })
})
