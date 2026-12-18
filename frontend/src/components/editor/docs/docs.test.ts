/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom

import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import * as mammoth from "mammoth"
import { htmlToDocxBlob } from "./html-to-docx"
import { useDocs } from "./store"

const REAL_DOCX =
  "/Users/dev/Desktop/experiments/ss_trash/new_world/new_trash/demo/out/SorceryStudio_Manuscript_7.23.docx"

describe("docs ingest (mammoth → HTML)", () => {
  it("parses a real .docx to non-empty HTML", async () => {
    const { value } = await mammoth.convertToHtml({
      buffer: readFileSync(REAL_DOCX),
    })
    expect(value).toBeTruthy()
    expect(value).toContain("<")
  })

  it("handles an empty file path gracefully", async () => {
    await expect(
      mammoth.convertToHtml({ buffer: Buffer.alloc(0) })
    ).rejects.toThrow()
  })
})

describe("docs store", () => {
  it("ingest → setHtml → serialize produces a valid .docx round-trip", async () => {
    const s = useDocs.getState()
    s.ingest("t1", "<p>hello <strong>world</strong></p>")
    expect(useDocs.getState().docs["t1"].html).toContain("hello")

    s.setHtml("t1", "<h1>title</h1><p>edited</p>")
    const b64 = await useDocs.getState().serialize("t1")
    expect(b64).toBeTruthy()
    // docx is a zip — magic bytes PK
    const bin = atob(b64!)
    expect(bin.slice(0, 2)).toBe("PK")

    // and it parses back
    const { value } = await mammoth.convertToHtml({
      buffer: Buffer.from(bin, "binary"),
    })
    expect(value).toContain("title")
    expect(value).toContain("edited")
  })
})

describe("html-to-docx conversion", () => {
  it("converts headings, lists, and styled spans", async () => {
    const blob = await htmlToDocxBlob(
      '<h2>Section</h2><ul><li>item</li></ul><p><span style="color:red">red</span></p>'
    )
    expect(blob.size).toBeGreaterThan(100)
    const bin = await blob.text()
    expect(bin.slice(0, 2)).toBe("PK")
  })
})
