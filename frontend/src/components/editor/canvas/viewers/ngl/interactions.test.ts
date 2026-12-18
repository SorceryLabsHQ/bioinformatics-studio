/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import {
  DEFAULT_SITE_TYPES,
  INTERACTIONS,
  SITE_SURFACE_OPTIONS,
  isSiteSurface,
  normalizeSiteTypes,
  siteContactParams,
} from "./interactions"

describe("INTERACTIONS", () => {
  it("keeps the historical default set — the view only grows on demand", () => {
    expect(DEFAULT_SITE_TYPES).toEqual(["hydrogenBond", "weakHydrogenBond", "hydrophobic"])
  })

  it("every key is unique and defaults carry a label + swatch", () => {
    const keys = INTERACTIONS.map((i) => i.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const i of INTERACTIONS) {
      expect(i.label.length).toBeGreaterThan(0)
      expect(i.color).toMatch(/^#[0-9a-f]{6}$/i)
    }
  })
})

describe("siteContactParams", () => {
  it("maps enabled types to NGL boolean flags on the sele", () => {
    const p = siteContactParams("10-20:A", ["hydrogenBond", "cationPi"])
    expect(p).toEqual({ sele: "10-20:A", hydrogenBond: true, cationPi: true })
  })

  it("ignores keys NGL doesn't know", () => {
    const p = siteContactParams("ligand", ["hbond", "hydrophobic"])
    expect(p).toEqual({ sele: "ligand", hydrophobic: true })
  })
})

describe("normalizeSiteTypes", () => {
  it("non-arrays stay null so callers keep the default", () => {
    for (const v of [undefined, "hbond", 3, {}, null]) expect(normalizeSiteTypes(v)).toBeNull()
  })
  it("drops unknown keys and dedupes; [] is a real answer", () => {
    expect(normalizeSiteTypes(["cationPi", "junk", "cationPi"])).toEqual(["cationPi"])
    expect(normalizeSiteTypes([])).toEqual([])
  })
})

describe("isSiteSurface", () => {
  it("accepts the option set only", () => {
    for (const o of SITE_SURFACE_OPTIONS) expect(isSiteSurface(o.value)).toBe(true)
    for (const v of ["", "Gold", "surface", 0, null]) expect(isSiteSurface(v)).toBe(false)
  })
})
