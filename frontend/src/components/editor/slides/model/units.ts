/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Unit + XML helpers shared by the OOXML reader/writer. Stage px are
 * 96dpi CSS pixels; OOXML uses EMUs (914400/inch → 9525/px) and
 * font sizes in 1/100 pt; angles in 1/60000 degree. */

export const EMU_PER_PX = 9525
export const emuToPx = (emu: number): number => emu / EMU_PER_PX
export const pxToEmu = (px: number): number => Math.round(px * EMU_PER_PX)
export const emuDeg = (deg: number): number => deg * 60000
export const degFromEmu = (rot: number): number => rot / 60000
/** pptx font sizes are in hundredths of a point */
export const ptFromHundreths = (sz: number): number => sz / 100
export const ptToHundreths = (pt: number): number => Math.round(pt * 100)

export function parseXml(text: string): Document {
  return new DOMParser().parseFromString(text, "application/xml")
}

/** querySelector wrapper tolerant of namespace prefixes — OOXML files
 *  always carry them and DOMParser handles them natively. */
export function qs(el: ParentNode, sel: string): Element | null {
  return el.querySelector(sel)
}
export function qsa(el: ParentNode, sel: string): Element[] {
  return Array.from(el.querySelectorAll(sel))
}

/** first matching descendant in ANY namespace, matched on localName —
 *  for attributes/elements whose prefix varies across producers. */
export function byLocal(el: Element | Document, name: string): Element | null {
  const all = (el as Element).getElementsByTagName
    ? (el as Element).getElementsByTagName("*")
    : (el as Document).documentElement.getElementsByTagName("*")
  for (const n of Array.from(all)) if (n.localName === name) return n
  return null
}

export function child(el: Element, localName: string): Element | null {
  for (const c of Array.from(el.children)) if (c.localName === localName) return c
  return null
}
export function children(el: Element, localName: string): Element[] {
  return Array.from(el.children).filter((c) => c.localName === localName)
}

/** OOXML color — returns #rrggbb from srgbClr, or a scheme fallback. */
export function ooxmlColor(el: Element | null, scheme: Record<string, string> = {}): string | undefined {
  if (!el) return undefined
  const srgb = byLocal(el, "srgbClr")
  if (srgb) {
    const v = srgb.getAttribute("val")
    // val is attacker-controlled XML — ST_HexColor is 6 (or 8) hex digits;
    // anything else is dropped so it can't become markup downstream
    if (v && /^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(v)) return `#${v.toLowerCase()}`
  }
  const schemeClr = byLocal(el, "schemeClr")
  if (schemeClr) {
    const v = schemeClr.getAttribute("val") ?? ""
    if (scheme[v]) return scheme[v]
    const fallback: Record<string, string> = {
      tx1: "#000000", tx2: "#44546a", bg1: "#ffffff", bg2: "#e7e6e6",
      dk1: "#000000", dk2: "#44546a", lt1: "#ffffff", lt2: "#e7e6e6",
      accent1: "#4472c4", accent2: "#ed7d31", accent3: "#a5a5a5",
      accent4: "#ffc000", accent5: "#5b9bd5", accent6: "#70ad47",
    }
    if (fallback[v]) return fallback[v]
  }
  const prst = byLocal(el, "prstClr")
  if (prst) {
    const v = prst.getAttribute("val")
    if (v) return `#${namedColor(v)}`
  }
  return undefined
}

const NAMED: Record<string, string> = {
  black: "000000", white: "ffffff", red: "ff0000", green: "008000",
  blue: "0000ff", yellow: "ffff00", gray: "808080", grey: "808080",
}
function namedColor(v: string): string {
  return NAMED[v] ?? "000000"
}

/** alpha → opacity multiplier (OOXML alpha is 1/1000 %). */
export function alphaOf(el: Element | null): number | undefined {
  if (!el) return undefined
  const a = byLocal(el, "alpha")
  if (!a) return undefined
  const v = Number(a.getAttribute("val"))
  return Number.isFinite(v) ? v / 100000 : undefined
}

/** prefix-tolerant attribute read — getAttribute("r:id") misses in
 *  some DOM implementations (happy-dom), so fall back to scanning
 *  attributes. Exact qualified-name match wins over localName so
 *  attr(el,"r:id") never picks up a plain id="…" on the same node. */
export function attr(el: Element | null | undefined, name: string): string | null {
  if (!el) return null
  const direct = el.getAttribute(name)
  if (direct != null) return direct
  const local = name.includes(":") ? name.slice(name.indexOf(":") + 1) : name
  const at = Array.from(el.attributes)
  return (
    at.find((a) => a.name === name) ??
    at.find((a) => a.localName === local)
  )?.value ?? null
}

export function num(v: string | null | undefined): number | undefined {
  const n = Number(v)
  return v != null && v !== "" && Number.isFinite(n) ? n : undefined
}

export function dataUri(mime: string, bytes: Uint8Array): string {
  let bin = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk)
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return `data:${mime};base64,${btoa(bin)}`
}

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", bmp: "image/bmp", webp: "image/webp",
  svg: "image/svg+xml", tiff: "image/tiff",
  mp4: "video/mp4", mp3: "audio/mpeg", wav: "audio/wav",
}
export function mimeFor(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  return MIME[ext] ?? "application/octet-stream"
}
