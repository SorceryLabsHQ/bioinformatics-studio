/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { ooxmlColor } from "./units"

const el = (xml: string) =>
  new DOMParser().parseFromString(xml, "text/xml").documentElement

describe("ooxmlColor", () => {
  it("accepts a real hex color", () => {
    expect(ooxmlColor(el(`<a><srgbClr val="aAbBcC"/></a>`))).toBe("#aabbcc")
  })

  it("rejects a non-hex val instead of passing markup through", () => {
    expect(ooxmlColor(el(`<a><srgbClr val='x&quot;&gt;&lt;img src=x&gt;'/></a>`))).toBeUndefined()
    expect(ooxmlColor(el(`<a><srgbClr val="javascript:alert(1)"/></a>`))).toBeUndefined()
    expect(ooxmlColor(el(`<a><srgbClr val="zzz"/></a>`))).toBeUndefined()
  })
})
