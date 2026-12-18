/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* A table cell whose text is a complete JSON object/array gets a {}
 * button injected at its end — click swaps the cell's raw text for a
 * pretty-printed view inside the REAL <td> (the raw text collapses via
 * a node decoration, the pretty <pre> renders from the widget). Widget
 * decorations, not node views: a React node view's outer dom is always
 * a <div>, which can't live inside <tr> (it stacked every cell
 * vertically). The cell's text itself is never rewritten. */
import { Extension } from "@tiptap/core"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"
import { cellJsonValue } from "./cell-json"

const jsonCellKey = new PluginKey<Set<number>>("jsonCell")

/* lucide Braces — same paths the React icon renders */
const BRACES_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" ' +
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 ' +
  '1.1.9 2 2 2h1"/><path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 ' +
  '2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/></svg>'

const CELL_TYPES = new Set(["tableCell", "tableHeader"])

export const JsonCells = Extension.create({
  name: "jsonCells",

  addProseMirrorPlugins() {
    return [new Plugin<Set<number>>({
      key: jsonCellKey,
      state: {
        init: () => new Set<number>(),
        apply(tr, open) {
          const toggle = tr.getMeta(jsonCellKey)
          if (toggle != null) {
            const next = new Set(open)
            if (next.has(toggle)) next.delete(toggle)
            else next.add(toggle)
            return next
          }
          // cell positions shift with edits — remap, stale entries die
          // with their cell
          return tr.docChanged
            ? new Set([...open].map((p) => tr.mapping.map(p)))
            : open
        },
      },
      props: {
        decorations(state) {
          const open = jsonCellKey.getState(state) ?? new Set<number>()
          const decos: Decoration[] = []
          state.doc.descendants((node, pos) => {
            if (!CELL_TYPES.has(node.type.name)) return
            const json = cellJsonValue(node.textContent)
            if (json == null) return
            const cellPos = pos
            const isOpen = open.has(cellPos)
            if (isOpen) {
              /* collapse the cell's raw text — the widget sits inside
               * the same <p>, so we can't hide it; shrinking the
               * paragraph's font hides the text while the widget's own
               * sized content survives */
              decos.push(Decoration.node(
                cellPos, cellPos + node.nodeSize,
                { class: "nbk-json-open" },
              ))
            }
            decos.push(Decoration.widget(
              // end of the cell's last block — inline position, renders
              // inside the real <td>
              pos + node.nodeSize - 2,
              (view) => {
                const wrap = document.createElement("span")
                wrap.className =
                  "nbk-jsoncell-widget" + (isOpen ? " open" : "")
                wrap.contentEditable = "false"
                const btn = document.createElement("button")
                btn.type = "button"
                btn.className = "nbk-jsoncell-toggle"
                btn.title = isOpen
                  ? "Back to compact text" : "Pretty-print JSON"
                btn.setAttribute("aria-label", btn.title)
                btn.innerHTML = BRACES_SVG
                btn.addEventListener("mousedown", (e) => e.preventDefault())
                btn.addEventListener("click", () => {
                  view.dispatch(
                    view.state.tr.setMeta(jsonCellKey, cellPos))
                })
                wrap.appendChild(btn)
                if (isOpen) {
                  const pre = document.createElement("pre")
                  pre.className = "nbk-jsoncell-pretty"
                  pre.textContent = JSON.stringify(json, null, 2)
                  wrap.appendChild(pre)
                }
                return wrap
              },
              {
                side: 1,
                // the open/closed variant must be a DIFFERENT key —
                // same-key widgets keep their old DOM and toDOM never
                // re-runs (the button would look dead on first click)
                key: `jsoncell-${cellPos}-${isOpen ? "open" : "shut"}`,
                // PM leaves the widget's DOM entirely alone — button
                // clicks and text selection inside the pre stay native
                stopEvent: () => true,
                ignoreSelection: true,
              },
            ))
          })
          return DecorationSet.create(state.doc, decos)
        },
      },
    })]
  },
})
