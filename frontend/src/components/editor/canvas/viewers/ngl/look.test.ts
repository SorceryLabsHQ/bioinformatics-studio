/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { LOOKS, LOOK_OPTIONS, STAGE_DEFAULTS, isLook } from "./look"

/* The look table is the contract: flat must stay a no-op (old views
 * render unchanged), and every key a look writes must be resettable —
 * switching back to flat writes STAGE_DEFAULTS + flat's empty table. */

describe("LOOKS", () => {
  it("flat is a pure no-op", () => {
    expect(LOOKS.flat.stage).toEqual({})
    expect(LOOKS.flat.material).toEqual({})
    expect(LOOKS.flat.sceneBg).toBeUndefined()
  })

  it("studio adds depth fog, stronger lighting and glossier materials", () => {
    expect(LOOKS.studio.stage.lightIntensity).toBeGreaterThan(STAGE_DEFAULTS.lightIntensity)
    expect(LOOKS.studio.stage.fogNear).toBeGreaterThan(0)
    expect(LOOKS.studio.stage.fogFar).toBeGreaterThan(LOOKS.studio.stage.fogNear)
    expect(LOOKS.studio.stage.sampleLevel).toBeGreaterThan(STAGE_DEFAULTS.sampleLevel)
    expect(LOOKS.studio.material.roughness).toBeLessThan(0.4) // under NGL's default
  })

  it("publication pins a light background and matte materials", () => {
    expect(LOOKS.publication.sceneBg).toBe("light")
    expect(LOOKS.publication.material.roughness).toBeGreaterThan(LOOKS.studio.material.roughness as number)
  })

  it("every look stage key has a reset value in STAGE_DEFAULTS", () => {
    for (const def of Object.values(LOOKS)) {
      for (const k of Object.keys(def.stage)) {
        expect(STAGE_DEFAULTS).toHaveProperty(k)
      }
    }
  })
})

describe("isLook", () => {
  it("accepts exactly the option values", () => {
    for (const o of LOOK_OPTIONS) expect(isLook(o.value)).toBe(true)
  })
  it("rejects junk and near-misses", () => {
    for (const v of ["", "STUDIO", "Studio ", "glossy", 0, null, undefined, {}])
      expect(isLook(v)).toBe(false)
  })
})
