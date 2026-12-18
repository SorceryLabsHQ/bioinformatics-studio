/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Measurement math — NGL's angle/dihedral representations draw the
 * visuals; these functions compute the values the UI and the agent
 * report. Pure math, no NGL types, so the unit tests don't need a
 * stage. */

export type MeasureKind = "distance" | "angle" | "dihedral"
export type Vec3 = [number, number, number]

export const MEASURE_KINDS: MeasureKind[] = ["distance", "angle", "dihedral"]

/** atoms a pick sequence needs for this kind */
export const measureArity = (k: MeasureKind): number =>
  k === "distance" ? 2 : k === "angle" ? 3 : 4

export const isMeasureKind = (v: unknown): v is MeasureKind =>
  typeof v === "string" && (MEASURE_KINDS as string[]).includes(v)

/** NGL representation param that carries the atom group for a kind */
export const measureParam = (k: MeasureKind): string =>
  k === "distance" ? "atomPair" : k === "angle" ? "atomTriple" : "atomQuad"

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const norm = (a: Vec3): number => Math.hypot(a[0], a[1], a[2])
const unit = (a: Vec3): Vec3 => {
  const n = norm(a)
  return n === 0 ? [0, 0, 0] : [a[0] / n, a[1] / n, a[2] / n]
}

export const distAng = (a: Vec3, b: Vec3): number => norm(sub(a, b))

/** angle at the middle atom b, 0–180° */
export function angleDeg(a: Vec3, b: Vec3, c: Vec3): number {
  const ba = unit(sub(a, b))
  const bc = unit(sub(c, b))
  const cos = Math.min(1, Math.max(-1, dot(ba, bc)))
  return (Math.acos(cos) * 180) / Math.PI
}

/** dihedral of the four-atom chain, −180…180° (trans = 180, cis = 0) */
export function dihedralDeg(a: Vec3, b: Vec3, c: Vec3, d: Vec3): number {
  const b0 = sub(b, a)
  const b1 = sub(c, b)
  const b2 = sub(d, c)
  const n1 = unit(cross(b0, b1))
  const n2 = unit(cross(b1, b2))
  const m1 = cross(n1, unit(b1))
  return (Math.atan2(dot(m1, n2), dot(n1, n2)) * 180) / Math.PI
}

/** one number for a measurement — NaN when the arity doesn't match */
export function measureValue(kind: MeasureKind, pos: Vec3[]): number {
  if (pos.length !== measureArity(kind)) return NaN
  if (kind === "distance") return distAng(pos[0], pos[1])
  if (kind === "angle") return angleDeg(pos[0], pos[1], pos[2])
  return dihedralDeg(pos[0], pos[1], pos[2], pos[3])
}

export const measureUnit = (kind: MeasureKind): string =>
  kind === "distance" ? "Å" : "°"
