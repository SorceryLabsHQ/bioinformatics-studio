/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Notebook schema — all block nodes register and the .nbk envelope
 * round-trips through parseNbkDoc/serialize semantics. */

import { describe, expect, it } from "vitest"
import { getSchema } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import { nbkExtensions } from "./extensions"
import { notebookBodyMd } from "./exportMd"
import { exportNotebookHtml } from "./exportHtml"

const schema = getSchema([StarterKit, ...nbkExtensions()])

describe("notebook schema", () => {
  it("registers every block node", () => {
    for (const name of [
      "fileTable", "nbkImage", "nbkStructure", "nbkHiglass", "nbkNodeOutput",
      "queryBlock", "dbImport", "datasheet", "calcBlock",
      "bufferBlock", "timerBlock", "sequenceBlock",
      "nbkColumns", "nbkColumn",
    ]) {
      expect(schema.nodes[name], name).toBeDefined()
    }
    expect(schema.nodes.entityChip?.spec.inline).toBe(true)
    expect(schema.nodes.taskItem).toBeDefined()
  })

  it("nbkColumns groups nbkColumn children that hold blocks", () => {
    const cols = schema.nodes.nbkColumns.createAndFill(null, [
      schema.nodes.nbkColumn.create(null, [
        schema.nodes.nbkImage.create({ src: "a.png" }),
      ]),
      schema.nodes.nbkColumn.create({ width: 40 }, [
        schema.nodes.paragraph.create(null, schema.text("note")),
      ]),
    ])
    expect(cols).toBeTruthy()
    expect(cols!.childCount).toBe(2)
    // columns must not be nestable at the top level of a column's content
    expect(cols!.child(0).type.name).toBe("nbkColumn")
    // a bare column can't live at doc level (no `block` group)
    expect(
      schema.nodes.doc.createAndFill({}, [
        schema.nodes.nbkColumn.create(null, [
          schema.nodes.paragraph.create(),
        ]),
      ])
    ).toBeNull()
  })

  it("block nodes are atom blocks", () => {
    expect(schema.nodes.queryBlock.spec.atom).toBe(true)
    expect(schema.nodes.queryBlock.spec.group).toBe("block")
  })

  it("viewer blocks default locked, and an unlock survives serialization", () => {
    for (const name of ["nbkStructure", "nbkHiglass", "nbkNodeOutput"]) {
      const n = schema.nodes[name].createAndFill()
      expect(n!.attrs.locked, name).toBe(true)
    }
    // create → toJSON → fromJSON round trip (what an .nbk save/load does)
    const node = schema.nodes.nbkStructure.create({ locked: false })
    const back = schema.nodes.nbkStructure.create(node.toJSON().attrs)
    expect(back.attrs.locked).toBe(false)
  })
})

describe("nbk doc validation", () => {
  it("accepts a doc containing a datasheet + query block", () => {
    const doc = schema.nodes.doc.createAndFill({}, [
      schema.nodes.heading.create(
        { level: 1 },
        schema.text("entry")
      ),
      schema.nodes.datasheet.create({
        rows: [["a", "1"]],
        columns: [{ title: "x", type: "text" }, { title: "y", type: "number" }],
      }),
      schema.nodes.queryBlock.create({
        sql: "SELECT 1",
        sources: ["hits.csv"],
      }),
      schema.nodes.timerBlock.create({ label: "ligation", totalSec: 600 }),
    ])
    expect(doc).toBeTruthy()
    expect(doc!.childCount).toBe(4)
  })

  /* the exact shape backend md_to_nodes persists for a GFM table */
  const tableJson = {
    type: "doc",
    content: [{
      type: "table",
      content: [
        { type: "tableRow", content: [
          { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Gene" }] }] },
          { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "p" }] }] },
        ] },
        { type: "tableRow", content: [
          { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "TP53", marks: [{ type: "bold" }] }] }] },
          { type: "tableCell", content: [{ type: "paragraph" }] },
        ] },
      ],
    }],
  }

  it("accepts the table doc the backend writes (agent markdown tables render)", () => {
    // Node.fromJSON throws on any node the schema doesn't know —
    // before the table extensions this threw "Unknown node type: table"
    const doc = schema.nodeFromJSON(tableJson)
    doc.check()
    expect(doc.firstChild?.type.name).toBe("table")
    expect(doc.firstChild?.childCount).toBe(2)
    expect(schema.nodes.tableHeader).toBeDefined()
    expect(schema.nodes.tableCell).toBeDefined()
  })

  it("exports tables to markdown and html instead of dropping them", () => {
    const md = notebookBodyMd(tableJson)
    expect(md).toContain("| Gene | p |")
    expect(md).toContain("| --- | --- |")
    expect(md).toContain("| **TP53** |  |")
    const html = exportNotebookHtml(tableJson, "t")
    expect(html).toContain("<th><p>Gene</p></th>")
    expect(html).toContain("<td><p><strong>TP53</strong></p></td>")
  })
})
