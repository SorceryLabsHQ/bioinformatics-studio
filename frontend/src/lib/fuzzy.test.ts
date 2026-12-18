/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { fuzzyBest, fuzzyMatch } from "@/lib/fuzzy"

describe("fuzzyMatch", () => {
  it("matches subsequences and reports the matched positions", () => {
    const m = fuzzyMatch("sf", "Save File")!
    expect(m).not.toBeNull()
    expect(m.indices).toEqual([0, 5])
  })

  it("returns null when the query can't be found in order", () => {
    expect(fuzzyMatch("zzz", "Save File")).toBeNull()
    expect(fuzzyMatch("el", "le")).toBeNull() // order matters
  })

  it("strips spaces from the query — 'new fi' matches 'New File'", () => {
    expect(fuzzyMatch("new fi", "New File")).not.toBeNull()
  })

  it("is case-insensitive", () => {
    expect(fuzzyMatch("readme", "README.md")).not.toBeNull()
  })

  it("exact beats prefix beats scattered", () => {
    const exact = fuzzyMatch("save", "save")!.score
    const prefix = fuzzyMatch("save", "save file")!.score
    const scattered = fuzzyMatch("svf", "save file")!.score
    expect(exact).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(scattered)
  })

  it("prefers word-boundary hits — 'test' in test.py over attest.py", () => {
    const boundary = fuzzyMatch("test", "test.py")!.score
    const buried = fuzzyMatch("test", "attest.py")!.score
    expect(boundary).toBeGreaterThan(buried)
  })

  it("rewards consecutive runs — 'file' beats 'f_i_l_e' spread", () => {
    const run = fuzzyMatch("file", "file.tsx")!.score
    const spread = fuzzyMatch("file", "factories list each.md")!.score
    expect(run).toBeGreaterThan(spread)
  })

  it("empty query matches everything with zero score", () => {
    const m = fuzzyMatch("", "anything")!
    expect(m.score).toBe(0)
    expect(m.indices).toEqual([])
  })
})

describe("fuzzyBest", () => {
  it("returns the strongest candidate — keyword aliases included", () => {
    const m = fuzzyBest("appearance", [
      "Use System Theme",
      "appearance mode auto dark light",
    ])
    expect(m).not.toBeNull()
  })

  it("null when nothing matches", () => {
    expect(fuzzyBest("xyz", ["Save File", undefined])).toBeNull()
  })
})
