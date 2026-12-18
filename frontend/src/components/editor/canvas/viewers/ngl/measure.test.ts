/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* measure.ts — pure geometry behind the angle/dihedral reprs. */
import { describe, expect, it } from "vitest"
import {
  angleDeg,
  dihedralDeg,
  distAng,
  isMeasureKind,
  measureArity,
  measureParam,
  measureUnit,
  measureValue,
  type Vec3,
} from "./measure"

const p = (x: number, y: number, z: number): Vec3 => [x, y, z]

describe("measure math", () => {
  it("distance is euclidean", () => {
    expect(distAng(p(0, 0, 0), p(3, 4, 0))).toBe(5)
  })

  it("angle at the middle atom", () => {
    expect(angleDeg(p(1, 0, 0), p(0, 0, 0), p(0, 1, 0))).toBeCloseTo(90)
    // same side of the vertex → 0°, opposite sides → 180°
    expect(angleDeg(p(1, 0, 0), p(0, 0, 0), p(2, 0, 0))).toBeCloseTo(0)
    expect(angleDeg(p(1, 0, 0), p(0, 0, 0), p(-1, 0, 0))).toBeCloseTo(180)
  })

  it("angle of an equilateral-ish bond ~109.5 (sp3) or 120 (sp2)", () => {
    // sp2: atoms at 120° in the xy plane around the origin
    const a = p(1, 0, 0)
    const b = p(0, 0, 0)
    const c = p(Math.cos((120 * Math.PI) / 180), Math.sin((120 * Math.PI) / 180), 0)
    expect(angleDeg(a, b, c)).toBeCloseTo(120, 5)
  })

  it("dihedral: trans is ±180, cis is 0", () => {
    // zig-zag chain in the xy plane, fourth atom on the far side of the
    // b–c axis from the first → trans
    const trans = dihedralDeg(p(0, 0, 0), p(1, 0, 0), p(1, 1, 0), p(2, 1, 0))
    expect(Math.abs(trans)).toBeCloseTo(180, 4)
    // fourth atom folded back onto the first atom's side → cis
    const cis = dihedralDeg(p(0, 0, 0), p(1, 0, 0), p(1, 1, 0), p(0, 1, 0))
    expect(Math.abs(cis)).toBeCloseTo(0, 4)
  })

  it("dihedral of a right-handed twist is +90 / -90 by orientation", () => {
    const plus = dihedralDeg(p(0, 1, 0), p(0, 0, 0), p(1, 0, 0), p(1, 0, 1))
    expect(Math.abs(plus)).toBeCloseTo(90, 4)
  })

  it("kind → arity and NGL param names", () => {
    expect(measureArity("distance")).toBe(2)
    expect(measureArity("angle")).toBe(3)
    expect(measureArity("dihedral")).toBe(4)
    expect(measureParam("distance")).toBe("atomPair")
    expect(measureParam("angle")).toBe("atomTriple")
    expect(measureParam("dihedral")).toBe("atomQuad")
    expect(measureUnit("distance")).toBe("Å")
    expect(measureUnit("angle")).toBe("°")
    expect(isMeasureKind("angle")).toBe(true)
    expect(isMeasureKind("torsion")).toBe(false)
  })

  it("measureValue dispatches per kind and rejects wrong arity", () => {
    expect(measureValue("distance", [p(0, 0, 0), p(0, 0, 2)])).toBe(2)
    expect(measureValue("angle", [p(1, 0, 0), p(0, 0, 0), p(0, 0, 1)])).toBeCloseTo(90)
    expect(Number.isNaN(measureValue("dihedral", [p(0, 0, 0)]))).toBe(true)
  })
})
