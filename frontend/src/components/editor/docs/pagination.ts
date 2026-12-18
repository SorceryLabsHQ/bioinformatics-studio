/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Pagination plugin — measures each top-level block's position and
 * inserts invisible widget spacers so blocks that would straddle a
 * page boundary start on the next page. Decorations only (the doc
 * stays untouched); white sheet divs are painted behind by the editor.
 *
 * Geometry (css px @ 96dpi): sheet 11in; usable height 9in (1in
 * margins); between consecutive usable regions a spacer of
 * 2in + GAP (bottom margin + gap + top margin). */

import { Extension } from "@tiptap/core"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view"

export const PAGE = 11 * 96
export const MARGIN = 96
export const USABLE = 9 * 96
export const GAP = 32

const key = new PluginKey("docxPagination")

/** top of page k's usable region, in prose-dom offsetTop space */
const pageTop = (k: number) => MARGIN + k * (PAGE + GAP)
const pageBottom = (k: number) => pageTop(k) + USABLE

let sig = ""

function measure(view: EditorView): { set: DecorationSet; sig: string } {
  const decos: Decoration[] = []
  const parts: string[] = []
  let shift = 0
  view.state.doc.forEach((_node, pos) => {
    const dom = view.nodeDOM(pos) as HTMLElement | null
    if (!dom || !dom.offsetHeight) return
    const top = dom.offsetTop + shift
    const bottom = top + dom.offsetHeight
    // find the page whose usable region contains this block's top
    const k = Math.max(0, Math.floor((top - MARGIN + GAP / 2) / (PAGE + GAP)))
    if (top >= pageBottom(k) || bottom > pageBottom(k)) {
      const push = pageTop(k + 1) - top
      if (push > 0) {
        const w = document.createElement("div")
        w.style.height = `${push}px`
        w.setAttribute("data-page-spacer", "")
        decos.push(Decoration.widget(pos, w, { side: -1 }))
        parts.push(`${pos}:${push}`)
        shift += push
      }
    }
  })
  return { set: DecorationSet.create(view.state.doc, decos), sig: parts.join("|") }
}

export const DocxPagination = Extension.create({
  name: "docxPagination",
  addProseMirrorPlugins() {
    let set = DecorationSet.empty
    let raf = 0
    return [
      new Plugin({
        key,
        view: (view) => {
          const run = () => {
            raf = 0
            /* compare on pos:push signature — heights change for the
             * same positions (font load, resize) and position-only
             * equality left stale spacers → overflow into the gap */
            const next = measure(view)
            if (next.sig !== sig) {
              sig = next.sig
              set = next.set
              view.dispatch(view.state.tr.setMeta(key, true))
            }
          }
          const schedule = () => {
            if (!raf) raf = requestAnimationFrame(run)
          }
          schedule()
          const ro = new ResizeObserver(schedule)
          ro.observe(view.dom)
          return {
            update: schedule,
            destroy: () => { cancelAnimationFrame(raf); ro.disconnect() },
          }
        },
        props: {
          decorations: () => set,
        },
      }),
    ]
  },
})
