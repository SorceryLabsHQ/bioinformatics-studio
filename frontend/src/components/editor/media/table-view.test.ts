/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { DelimitedStream, delimiterFor, parseDelimited } from "./table-view"

describe("parseDelimited", () => {
  it("splits plain rows", () => {
    expect(parseDelimited("a,b,c\n1,2,3", ",")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ])
  })

  it("tabs for tsv", () => {
    expect(parseDelimited("a\tb\n1\t2", "\t")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ])
  })

  it("quoted fields keep embedded delimiters", () => {
    expect(parseDelimited('a,"b,c",d', ",")).toEqual([["a", "b,c", "d"]])
    expect(parseDelimited('a\t"b\tc"\td', "\t")).toEqual([["a", "b\tc", "d"]])
  })

  it("doubled quotes escape to a literal quote", () => {
    expect(parseDelimited('"say ""hi""",x', ",")).toEqual([['say "hi"', "x"]])
  })

  it("quoted fields keep embedded newlines", () => {
    expect(parseDelimited('a,"line1\nline2"\nb,c', ",")).toEqual([
      ["a", "line1\nline2"],
      ["b", "c"],
    ])
  })

  it("handles \\r\\n line endings", () => {
    expect(parseDelimited("a,b\r\n1,2\r\n", ",")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ])
  })

  it("keeps empty fields, drops the trailing-newline ghost row", () => {
    expect(parseDelimited("a,,c\n,,\n", ",")).toEqual([
      ["a", "", "c"],
      ["", "", ""],
    ])
    expect(parseDelimited("a,b\n", ",")).toEqual([["a", "b"]])
  })

  it("handles an unterminated quoted field", () => {
    expect(parseDelimited('a,"unclosed', ",")).toEqual([["a", "unclosed"]])
  })

  it("quote mid-field is literal, not a field start", () => {
    expect(parseDelimited('a"b,c', ",")).toEqual([['a"b', "c"]])
  })

  it("empty input parses to no rows", () => {
    expect(parseDelimited("", ",")).toEqual([])
  })

  it("ragged rows keep their cells", () => {
    expect(parseDelimited("a,b,c\n1", ",")).toEqual([["a", "b", "c"], ["1"]])
  })
})

describe("DelimitedStream", () => {
  it("matches parseDelimited over arbitrary chunk boundaries", () => {
    const text =
      'h1,h2,h3\na,"b,c",3\nx,"line1\nline2","q""z"\nlast,row,here\n'
    for (const cut of [1, 5, 17, 40, 999]) {
      const s = new DelimitedStream(",")
      const rows = [...s.feed(text.slice(0, cut)),
                    ...s.feed(text.slice(cut))]
      const tail = s.finish()
      if (tail) rows.push(tail)
      expect(rows).toEqual(parseDelimited(text, ","))
    }
  })

  it("holds a quoted field across chunks", () => {
    const s = new DelimitedStream("\t")
    expect(s.feed('a\t"open')).toEqual([])
    expect(s.feed(' field\tclosed"')).toEqual([])
    expect(s.feed("\n1\t2")).toEqual([["a", "open field\tclosed"]])
    expect(s.finish()).toEqual(["1", "2"])
  })

  it("finish returns the unterminated tail row", () => {
    const s = new DelimitedStream(",")
    s.feed("a,b\n1,2")
    expect(s.finish()).toEqual(["1", "2"])
  })

  it("empty stream finishes to null", () => {
    expect(new DelimitedStream(",").finish()).toBeNull()
    const s = new DelimitedStream(",")
    s.feed("a,b\n")
    expect(s.finish()).toBeNull()
  })
})

describe("delimiterFor", () => {
  it("extension wins", () => {
    expect(delimiterFor("x.csv", "a\tb").ch).toBe(",")
    expect(delimiterFor("x.tsv", "a,b").ch).toBe("\t")
    expect(delimiterFor("x.tab", "a,b").ch).toBe("\t")
  })

  it("sniffs when the extension is unknown", () => {
    expect(delimiterFor("x.dat", "a\tb\tc\n1\t2\t3").ch).toBe("\t")
    expect(delimiterFor("x.dat", "a,b,c\n1,2,3").ch).toBe(",")
  })
})
