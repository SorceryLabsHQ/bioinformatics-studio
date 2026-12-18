/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { isTextish, parseDelimited } from "./textfile"

describe("isTextish", () => {
  it("accepts markdown by ext even when the browser mime is empty", () => {
    expect(isTextish("notes.md", "")).toBe(true)
    expect(isTextish("data.CSV", "text/csv")).toBe(true)
    expect(isTextish("j.qmd", "")).toBe(true)
    expect(isTextish("blob.bin", "application/octet-stream")).toBe(false)
  })
})

describe("parseDelimited", () => {
  it("sniffs tsv vs csv from the header line", () => {
    expect(parseDelimited("a\tb\n1\t2")).toEqual([["a", "b"], ["1", "2"]])
    expect(parseDelimited("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]])
  })

  it("keeps quoted delimiters, escaped quotes, and embedded newlines", () => {
    const rows = parseDelimited(
      'g,note\nBRCA1,"hits, many"\nTP53,"say ""hi"""\nX,"line\nbreak"'
    )
    expect(rows[1]).toEqual(["BRCA1", "hits, many"])
    expect(rows[2]).toEqual(["TP53", 'say "hi"'])
    expect(rows[3]).toEqual(["X", "line\nbreak"])
  })

  it("ignores a trailing newline and crlf endings", () => {
    expect(parseDelimited("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ])
  })
})
