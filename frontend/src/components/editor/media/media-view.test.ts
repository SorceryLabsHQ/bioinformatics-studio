/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { mediaSrc } from "./media-view"

describe("mediaSrc", () => {
  it("base64 buffers become typed base64 data urls", () => {
    expect(mediaSrc("gel.png", "aGVsbG8=", "base64")).toBe(
      "data:image/png;base64,aGVsbG8="
    )
    expect(mediaSrc("rec.mp3", "QUJD", "base64")).toBe(
      "data:audio/mpeg;base64,QUJD"
    )
  })

  it("svg text becomes an encoded svg data url (no inline injection)", () => {
    const src = mediaSrc("icon.svg", '<svg><script>alert(1)</script></svg>', "utf-8")
    expect(src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    expect(src).not.toContain("<script>") // url-encoded, and <img> never runs scripts
    expect(decodeURIComponent(src.split(",")[1])).toContain("<svg>")
  })

  it("utf-8 content on a non-svg ext encodes safely (btoa would throw)", () => {
    // a text payload with chars outside latin-1 must not throw
    const src = mediaSrc("x.png", "héllo→", "utf-8")
    expect(src.startsWith("data:image/png;charset=utf-8,")).toBe(true)
  })

  it("unknown extensions fall back to octet-stream", () => {
    expect(mediaSrc("blob.xyz", "QUJD", "base64")).toBe(
      "data:application/octet-stream;base64,QUJD"
    )
  })
})
