/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Slide → PNG for the agent `snapshot` op. No rasterizer dependency:
 * clone the stage DOM, inline computed styles + images, wrap it in a
 * <foreignObject> SVG and draw that to a canvas — the same trick
 * html-to-image uses, minus the parts a slide deck doesn't need.
 *
 * Limits worth knowing: web fonts don't travel into SVG-in-<img>
 * (system fonts do), and cross-origin <img> sources that failed CORS
 * render blank rather than tainting the canvas. */

/* computed-style properties that matter for the slide render —
 * copying everything (300+ props × hundreds of nodes) is slower and
 * no better; this is the layout+paint surface of the slide DOM */
const PROPS = [
  "position", "display", "left", "top", "right", "bottom",
  "width", "height", "min-width", "min-height", "max-width", "max-height",
  "margin", "padding", "box-sizing", "overflow", "overflow-x", "overflow-y",
  "transform", "transform-origin", "border-radius", "opacity", "z-index",
  "background", "background-color", "background-image", "background-size",
  "background-position", "background-repeat",
  "border", "border-color", "border-width", "border-style", "outline",
  "box-shadow", "color", "font", "font-family", "font-size",
  "font-weight", "font-style", "line-height", "letter-spacing",
  "text-align", "text-decoration", "text-transform", "white-space",
  "word-break", "vertical-align", "object-fit", "object-position",
  "flex", "flex-direction", "flex-wrap", "align-items", "justify-content",
  "gap", "grid-template-columns", "border-collapse", "border-spacing",
  "visibility", "clip-path", "filter", "pointer-events", "user-select",
  "text-shadow", "list-style", "text-indent", "direction", "content",
]

function inlineStyles(src: HTMLElement, dst: HTMLElement) {
  /* walk both trees in lockstep — cloneNode preserves structure, so
   * child index correspondence holds */
  const copy = (a: Element, b: Element) => {
    if (a instanceof HTMLElement || a instanceof SVGElement) {
      const cs = getComputedStyle(a as HTMLElement)
      const style = (b as HTMLElement).style
      for (const p of PROPS) style.setProperty(p, cs.getPropertyValue(p))
    }
    const ac = a.children, bc = b.children
    for (let i = 0; i < ac.length; i++) copy(ac[i], bc[i])
  }
  copy(src, dst)
}

/** <img> srcs inside an SVG-in-<img> can't fetch anything — inline
 * them as data URLs. Decoded same-origin images come off the canvas;
 * anything else tries fetch, and failures keep the src (blank). */
async function inlineImages(root: HTMLElement) {
  const imgs = [...root.querySelectorAll("img")]
  await Promise.all(imgs.map(async (img) => {
    const src = img.src
    if (!src || src.startsWith("data:")) return
    try {
      if (img.naturalWidth > 0) {
        const c = document.createElement("canvas")
        c.width = img.naturalWidth
        c.height = img.naturalHeight
        c.getContext("2d")!.drawImage(img, 0, 0)
        img.src = c.toDataURL("image/png")
        return
      }
      throw new Error("not decoded")
    } catch {
      try {
        const blob = await (await fetch(src)).blob()
        img.src = await new Promise<string>((res, rej) => {
          const fr = new FileReader()
          fr.onload = () => res(fr.result as string)
          fr.onerror = rej
          fr.readAsDataURL(blob)
        })
      } catch { /* leave the src — blank beats a broken snapshot */ }
    }
  }))
}

/** the clone of `src` ready for foreignObject rasterization: styles
 * inlined, editing chrome removed, root transform normalized.
 * Exported separately from the raster tail (canvas/img don't exist in
 * test environments) so the DOM surgery is unit-testable. */
export function prepClone(src: HTMLElement): HTMLElement {
  const clone = src.cloneNode(true) as HTMLElement
  /* inline FIRST, while the clone tree still mirrors src child-for-
   * child — removing nodes earlier breaks the index correspondence
   * the walker relies on (crash or styles on the wrong nodes) */
  inlineStyles(src, clone)
  /* drop editing affordances — selection chrome, resize strips, the
   * rubber band; none of them are slide content */
  clone.querySelectorAll("[data-sel-chrome]").forEach((n) => n.remove())
  clone.querySelectorAll<HTMLElement>("*").forEach((n) => {
    if (/-resize$/.test(n.style?.cursor ?? "")) n.remove()
  })
  /* the stage is scale()-transformed for zoom — the snapshot wants
   * deck px 1:1 (factor handles output resolution). Reset AFTER the
   * copy pass: PROPS carries "transform" and would paste the zoom
   * scale right back onto the root */
  clone.style.transform = "none"
  clone.style.transformOrigin = ""
  clone.style.transition = "none"
  return clone
}

/** rasterize an element's rendered subtree to a PNG blob.
 *  `factor` is the output scale (2 = retina, 1280→2560px). */
export async function domToPng(src: HTMLElement, factor = 2): Promise<Blob> {
  const clone = prepClone(src)
  await inlineImages(clone)

  const w = src.clientWidth || src.offsetWidth
  const h = src.clientHeight || src.offsetHeight
  const xml = new XMLSerializer().serializeToString(clone)
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" ` +
    `width="${w * factor}" height="${h * factor}" viewBox="0 0 ${w} ${h}">` +
    `<foreignObject width="${w}" height="${h}">` +
    `<div xmlns="http://www.w3.org/1999/xhtml">${xml}</div>` +
    `</foreignObject></svg>`

  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }))
  try {
    const img = new Image()
    await new Promise<void>((res, rej) => {
      img.onload = () => res()
      img.onerror = () => rej(new Error("slide svg rasterize failed"))
      img.src = url
    })
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.round(w * factor))
    canvas.height = Math.max(1, Math.round(h * factor))
    const g = canvas.getContext("2d")
    if (!g) throw new Error("canvas unavailable")
    g.drawImage(img, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))),
        "image/png"))
  } finally {
    URL.revokeObjectURL(url)
  }
}
