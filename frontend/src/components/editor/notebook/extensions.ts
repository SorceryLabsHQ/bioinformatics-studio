/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { Node, Extension, mergeAttributes, ReactNodeViewRenderer } from "@tiptap/react"
import { Markdown } from "@tiptap/markdown"
import Suggestion from "@tiptap/suggestion"
import { NodeSelection, Plugin, PluginKey } from "@tiptap/pm/state"
import {
  Activity, Beaker, Calculator, CalendarPlus, Database, Dna, Droplets, FileDown, FileSpreadsheet,
  FlaskConical, Gem, Image as ImageIcon, ListChecks, Minus, Table2, Timer,
} from "lucide-react"
import TaskList from "@tiptap/extension-task-list"
import TaskItem from "@tiptap/extension-task-item"
import { Table, TableRow, TableCell, TableHeader } from "@tiptap/extension-table"
import {
  FileTableView, NbkImageView, NbkStructureView, NbkHiglassView, NbkNodeOutputView, QueryBlockView, DbImportView, DatasheetView,
} from "./NodeViews"
import { CalcView } from "./CalcView"
import { ColumnsView, ColumnView } from "./ColumnsView"
import { BufferView, TimerView, SequenceView, EntityChipView } from "./ExtraViews"
import { renderSlashMenu } from "./SlashMenu"
import type { SlashItem } from "./SlashMenu"
import { relativize, searchFiles, tableNameFor } from "./api"
import { JsonCells } from "./json-cells"

/* ─── generic atom block node factory ─── */

function blockNode(name: string, attrs: Record<string, unknown>, View: unknown, freeSelect = true) {
  const attrSpec: Record<string, { default: unknown }> = {}
  for (const [k, v] of Object.entries(attrs)) attrSpec[k] = { default: v }
  return Node.create({
    name,
    group: "block",
    atom: true,
    // PM only sets draggable on the nodeview DOM when the spec opts in —
    // data-drag-handle alone does nothing
    draggable: true,
    addAttributes() {
      return attrSpec
    },
    parseHTML() {
      return [{ tag: `div[data-nbk="${name}"]` }]
    },
    renderHTML({ HTMLAttributes }: { HTMLAttributes: Record<string, unknown> }) {
      return ["div", mergeAttributes(HTMLAttributes, { "data-nbk": name })]
    },
    /* freeSelect: leaf node views hardcode ignoreMutation to "ignore
     * everything EXCEPT selection" (options are never consulted), so a
     * drag inside always collapses to a whole-node selection. Patch
     * the instance — PM's CustomNodeViewDesc delegates ignoreMutation
     * to it — so DOM selections inside data cards stay native and
     * cell/sequence text becomes selectable. Block drag is unaffected
     * (that gates on spec.draggable, not this). */
    addNodeView() {
      const renderer = ReactNodeViewRenderer(View as never)
      if (!freeSelect) return renderer
      return (props: any) => {
        const nv = renderer(props) as any
        nv.ignoreMutation = () => true
        return nv
      }
    },
  })
}

export const FileTable = blockNode("fileTable", { src: "", mode: "live", snapshot: null }, FileTableView, true)
/* nbkImage stays non-freeSelect — it has no interactive content, so the
 * default behavior (click → NodeSelection ring, keyboard-delete) is
 * what you want there */
export const NbkImage = blockNode("nbkImage", { src: "" }, NbkImageView, false)
export const NbkStructure = blockNode("nbkStructure", { src: "", pdb_id: "", spec: null, view_state: null, locked: true }, NbkStructureView)
export const NbkHiglass = blockNode("nbkHiglass", { viewconf: null, view_state: null, locked: true }, NbkHiglassView)
export const NbkNodeOutput = blockNode(
  "nbkNodeOutput",
  { ws: "", path: "", node_id: "", title: "", mode: "live", snapshot: null, locked: true },
  NbkNodeOutputView,
  true
)
export const QueryBlock = blockNode(
  "queryBlock",
  { sql: "", sources: [] as string[], mode: "live", snapshot: null },
  QueryBlockView,
  true
)
export const DbImport = blockNode(
  "dbImport",
  { db_path: "", sources: [] as { path: string; table?: string }[], summary: null },
  DbImportView,
  true
)
export const Datasheet = blockNode(
  "datasheet",
  {
    rows: [["", ""], ["", ""]] as string[][],
    columns: [
      { title: "", type: "text" },
      { title: "", type: "number" },
    ] as { title: string; type: string }[],
  },
  DatasheetView
)

export const CalcBlock = blockNode("calcBlock", { calc: "dilution", inputs: {} as Record<string, unknown> }, CalcView)
export const BufferBlock = blockNode("bufferBlock", { recipe: "pbs1x", volMl: "500" }, BufferView)
export const TimerBlock = blockNode("timerBlock", { label: "", totalSec: 600, remaining: 600, startedAt: 0 }, TimerView)
export const SequenceBlock = blockNode("sequenceBlock", { src: "", rec: 0 }, SequenceView, true)

/* ─── columns — side-by-side block layout ───
 * nbkColumns > nbkColumn+ > block+. Created by the drop-beside plugin
 * below; resized via the strip between columns (widths live on the
 * columns node so a resize is one attr change = one undo step). */

export const NbkColumn = Node.create({
  name: "nbkColumn",
  content: "block+",
  isolating: true,
  addAttributes() {
    // percent of the columns row — null shares the row equally
    return { width: { default: null as number | null } }
  },
  parseHTML() {
    return [
      {
        tag: "div[data-nbk-column]",
        getAttrs: (el) => ({
          width:
            Number((el as HTMLElement).dataset.width) || null,
        }),
      },
    ]
  },
  renderHTML({ node, HTMLAttributes }: any) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-nbk-column": "",
        "data-width": node.attrs.width ?? "",
        style: `flex:0 0 ${node.attrs.width ?? 50}%`,
      }),
      0,
    ]
  },
  addNodeView() {
    return ReactNodeViewRenderer(ColumnView)
  },
})

export const NbkColumns = Node.create({
  name: "nbkColumns",
  group: "block",
  content: "nbkColumn+",
  isolating: true,
  parseHTML() {
    return [{ tag: "div[data-nbk-columns]" }]
  },
  renderHTML({ HTMLAttributes }: { HTMLAttributes: Record<string, unknown> }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-nbk-columns": "",
        style: "display:flex;align-items:stretch",
      }),
      0,
    ]
  },
  addNodeView() {
    return ReactNodeViewRenderer(ColumnsView)
  },
})

/* ─── columns drop + resize affordances ─── */

const MAX_COLS = 4

/** outer band of a rect = side-drop zone */
function bandFor(rect: { left: number; width: number }, x: number) {
  if (rect.width === 0) return null
  const frac = (x - rect.left) / rect.width
  return frac > 0.6 ? ("after" as const) : frac < 0.4 ? ("before" as const) : null
}

type SideDrop =
  | { kind: "pair"; pos: number; node: any; side: "before" | "after"; dom: HTMLElement }
  | { kind: "add"; colsPos: number; insertAt: number; side: "before" | "after"; dom: HTMLElement }

/** Where a pointer x/y would drop a block sideways: pair with a
 *  top-level block, or add a column inside/beside an existing group. */
function sideDropTarget(view: any, x: number, y: number): SideDrop | null {
  const doc = view.state.doc
  const rectOf = (pos: number) => {
    let dom = view.nodeDOM(pos) as HTMLElement | null
    // display:contents wrappers have no box — measure the first real child
    while (dom?.getBoundingClientRect && dom.getBoundingClientRect().width === 0 && dom.firstElementChild)
      dom = dom.firstElementChild as HTMLElement
    return dom?.getBoundingClientRect ? { dom, r: dom.getBoundingClientRect() } : null
  }
  const hitY = (r: DOMRect) => y >= r.top && y <= r.bottom
  let pos = 0
  for (let i = 0; i < doc.childCount; i++) {
    const node = doc.child(i)
    const hit = rectOf(pos)
    const here = pos
    pos += node.nodeSize
    if (!hit || !hitY(hit.r)) continue
    if (node.type.name === "nbkColumns") {
      if (node.childCount >= MAX_COLS) return null
      let cp = here + 1
      for (let c = 0; c < node.childCount; c++) {
        const col = node.child(c)
        const ch = rectOf(cp)
        cp += col.nodeSize
        if (!ch || x < ch.r.left || x > ch.r.right) continue
        const side = bandFor(ch.r, x)
        if (!side) return null
        return {
          kind: "add",
          colsPos: here,
          insertAt: c + (side === "after" ? 1 : 0),
          side,
          dom: ch.dom,
        }
      }
      return null
    }
    const side = bandFor(hit.r, x)
    if (!side) return null
    return { kind: "pair", pos: here, node, side, dom: hit.dom }
  }
  return null
}

function applyDrop(view: any, event: DragEvent, slice: any, moved: boolean): boolean {
  // only single block nodes can form/join columns — fall back
  // to the drag's NodeSelection node since PM's slice can arrive
  // wrapped differently in a native drop
  const dragNode = view.dragging?.node
  const dragged =
    slice.content.childCount === 1
      ? slice.content.firstChild
      : dragNode?.node ?? null
  if (
    !dragged ||
    !dragged.isBlock ||
    dragged.type.name === "nbkColumns" ||
    dragged.type.name === "nbkColumn"
  )
    return false
  const t = sideDropTarget(view, event.clientX, event.clientY)
  if (!t) return false
  const { nodes } = view.state.schema
  const doc = view.state.doc
  // real position of the dragged node: PM keeps a NodeSelection for it
  // on view.dragging (the doc selection may point elsewhere). eq() is
  // NOT safe here — two distinct blocks can have identical content.
  let srcPos = -1
  if (dragNode && doc.nodeAt(dragNode.from) === dragged) srcPos = dragNode.from
  if (srcPos < 0) {
    const sel = view.state.selection
    if (sel instanceof NodeSelection && sel.node === dragged) srcPos = sel.from
  }
  if (srcPos < 0)
    doc.descendants((n: any, off: number) => {
      if (srcPos < 0 && n === dragged) {
        srcPos = off
        return false
      }
      return true
    })
  // dropping a block on its own band must not wrap it with itself
  if (t.kind === "pair" && srcPos === t.pos) return false
  const tr = view.state.tr
  const wrap = (n: any) => nodes.nbkColumn.create(null, [n])
  if (t.kind === "pair") {
    const cols = nodes.nbkColumns.create(
      null,
      t.side === "after"
        ? [wrap(t.node), wrap(dragged)]
        : [wrap(dragged), wrap(t.node)]
    )
    tr.replaceWith(t.pos, t.pos + t.node.nodeSize, cols)
  } else {
    const cols = doc.nodeAt(t.colsPos)!
    let off = t.colsPos + 1
    for (let i = 0; i < t.insertAt; i++) off += cols.child(i).nodeSize
    tr.insert(off, nodes.nbkColumn.create(null, [dragged]))
    // widths renormalize to equal shares on the new count
    const grown = tr.doc.nodeAt(t.colsPos)!
    const w = Math.round((100 / grown.childCount) * 10) / 10
    let p = t.colsPos + 1
    for (let i = 0; i < grown.childCount; i++) {
      const c = grown.child(i)
      tr.setNodeMarkup(p, undefined, { ...c.attrs, width: w })
      p += c.nodeSize
    }
  }
  // a moved drag must also delete the source — PM only does
  // that on its default path, so returning true means we own it
  if (moved && srcPos >= 0) {
    const mapped = tr.mapping.map(srcPos, -1)
    tr.delete(mapped, mapped + dragged.nodeSize)
  }
  tr.setMeta("nbkColumnCleanup", true)
  tr.scrollIntoView()
  view.dispatch(tr)
  return true
}

/** Drop a dragged block on the outer ~30% band of a top-level block to
 *  put them side by side; inside a columns group the same gesture adds
 *  a column. A moving indicator (data-side-drop) highlights the band
 *  during dragover. Vertical drops fall through to PM's default. */
export const ColumnDrop = Extension.create({
  name: "nbkColumnDrop",
  addProseMirrorPlugins() {
    let lastHl: HTMLElement | null = null
    const clearHl = () => {
      if (lastHl) {
        delete lastHl.dataset.sideDrop
        lastHl = null
      }
    }
    return [
      new Plugin({
        key: new PluginKey("nbkColumnDrop"),
        // embedded viewers (NGL, HiGlass) stop drag events before they
        // bubble to PM — listen in the capture phase so side drops over
        // them still work
        view(view) {
          const over = (e: DragEvent) => {
            if (!view.dragging) return
            const t = sideDropTarget(view, e.clientX, e.clientY)
            if (t?.dom !== lastHl) clearHl()
            if (t) {
              t.dom.dataset.sideDrop = t.side === "before" ? "left" : "right"
              lastHl = t.dom
            }
            e.preventDefault()
          }
          const drop = (e: DragEvent) => {
            const d = view.dragging
            if (!d || !sideDropTarget(view, e.clientX, e.clientY)) return
            if (applyDrop(view, e, d.slice, d.move)) {
              e.preventDefault()
              e.stopPropagation()
              view.dragging = null
              clearHl()
            }
          }
          // text fields (inputs/textareas inside blocks) reject drags
          // unless dragenter is cancelled — without this they never
          // fire dragover and swallow the drop
          const enter = (e: DragEvent) => {
            if (view.dragging) e.preventDefault()
          }
          // while a block is being dragged, make form controls / canvases
          // pointer-transparent so the drag lands on the block itself
          const start = () => view.dom.classList.add("nbk-dragging")
          const stop = () => view.dom.classList.remove("nbk-dragging")
          view.dom.addEventListener("dragstart", start, true)
          document.addEventListener("dragend", stop, true)
          document.addEventListener("drop", stop, true)
          view.dom.addEventListener("dragenter", enter, true)
          view.dom.addEventListener("dragover", over, true)
          view.dom.addEventListener("drop", drop, true)
          return {
            destroy() {
              view.dom.removeEventListener("dragstart", start, true)
              document.removeEventListener("dragend", stop, true)
              document.removeEventListener("drop", stop, true)
              view.dom.removeEventListener("dragenter", enter, true)
              view.dom.removeEventListener("dragover", over, true)
              view.dom.removeEventListener("drop", drop, true)
              clearHl()
            },
          }
        },
        // keep column groups well-formed after ANY doc change: a block
        // deleted (drag-out, backspace, undo) leaves an empty column;
        // a group down to one column unwraps to normal flow. Columns
        // that only hold an empty paragraph count as empty.
        appendTransaction(trs, _old, state) {
          if (!trs.some((t) => t.docChanged)) return null
          const isEmptyCol = (c: any) =>
            c.childCount === 1 && c.firstChild.type.name === "paragraph" && c.firstChild.content.size === 0
          const fixes: { pos: number; size: number; repl: any[] }[] = []
          state.doc.forEach((n: any, off: number) => {
            if (n.type.name !== "nbkColumns") return
            const kept: any[] = []
            n.forEach((c: any) => { if (!isEmptyCol(c)) kept.push(c) })
            if (kept.length === n.childCount) return
            const repl =
              kept.length === 0 ? [] :
              kept.length === 1 ? kept[0].content.content :
              [n.type.create(n.attrs, kept.map((c: any) => c.type.create({ ...c.attrs, width: null }, c.content)))]
            fixes.push({ pos: off, size: n.nodeSize, repl })
          })
          if (!fixes.length) return null
          const tr = state.tr
          for (const f of fixes.reverse()) tr.replaceWith(f.pos, f.pos + f.size, f.repl)
          return tr
        },
        props: {
          handleDOMEvents: {
            dragover(view, event) {
              const t = sideDropTarget(view, event.clientX, event.clientY)
              if (t?.dom !== lastHl) clearHl()
              if (t) {
                t.dom.dataset.sideDrop = t.side === "before" ? "left" : "right"
                lastHl = t.dom
              }
            },
            drop() {
              clearHl()
            },
            dragleave() {
              clearHl()
            },
            dragend() {
              clearHl()
            },
          },
          handleDrop: (view, event, slice, moved) => applyDrop(view, event, slice, moved),
        },
      }),
    ]
  },
})

/* inline atom node — registry entity chip */
export const EntityChip = Node.create({
  name: "entityChip",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return { src: { default: "" } }
  },
  parseHTML() {
    return [{ tag: 'span[data-nbk="entityChip"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-nbk": "entityChip" })]
  },
  addNodeView() {
    return ReactNodeViewRenderer(EntityChipView)
  },
})

/* ─── block insertion helper (used by /menu and @file mentions) ─── */

export function insertBlockForFile(editor: any, path: string) {
  const src = relativize(path)
  const ext = (path.split(".").pop() || "").toLowerCase()
  const chain = editor.chain().focus()

  if (["csv", "tsv", "json", "parquet"].includes(ext)) {
    return chain.insertContent({ type: "fileTable", attrs: { src } }).run()
  }
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp"].includes(ext)) {
    return chain.insertContent({ type: "nbkImage", attrs: { src } }).run()
  }
  if (["pdb", "cif", "mmcif", "ent", "gro", "pqr", "mol2", "sdf"].includes(ext)) {
    return chain.insertContent({ type: "nbkStructure", attrs: { src } }).run()
  }
  if (["db", "sqlite", "sqlite3"].includes(ext)) {
    return chain
      .insertContent({
        type: "queryBlock",
        attrs: { sources: [src], sql: `SELECT * FROM "${tableNameFor(path)}" LIMIT 100` },
      })
      .run()
  }
  if (["fasta", "fa", "fna", "faa", "gb", "gbk", "seq"].includes(ext)) {
    return chain.insertContent({ type: "sequenceBlock", attrs: { src } }).run()
  }
  // registry entity → inline chip
  if (ext === "json" && (/\.entity\.json$/i.test(path) || /\/registry\//i.test(path))) {
    return chain.insertContent([{ type: "entityChip", attrs: { src } }, { type: "text", text: " " }]).run()
  }
  return chain.insertContent(`@${src} `).run()
}

/* ─── protocol templates ─── */

const h3 = (t: string) => ({ type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: t }] })
const para = () => ({ type: "paragraph" })
const sheet = (columns: { title: string; type: string }[], rows: string[][]) => ({
  type: "datasheet",
  attrs: { columns, rows },
})
const tasks = (items: string[]) => ({
  type: "taskList",
  content: items.map((t) => ({
    type: "taskItem",
    attrs: { checked: false },
    content: [{ type: "paragraph", content: t ? [{ type: "text", text: t }] : [] }],
  })),
})

const insertTemplate = (editor: any, title: string, body: any[]) => {
  const stamp = new Date().toLocaleString("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  })
  return editor
    .chain()
    .focus()
    .insertContent([
      { type: "horizontalRule" },
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: `${title} — ${stamp}` }] },
      ...body,
      { type: "paragraph" },
    ])
    .run()
}

const PROTOCOLS: { title: string; icon: SlashItem["icon"]; body: () => any[] }[] = [
  {
    title: "PCR protocol",
    icon: Dna,
    body: () => [
      h3("Reagents"),
      sheet(
        [
          { title: "Reagent", type: "text" },
          { title: "Stock", type: "text" },
          { title: "Final conc.", type: "text" },
          { title: "µL", type: "number" },
        ],
        [
          ["Template DNA", "", "", "1"],
          ["Forward primer", "10 µM", "0.5 µM", ""],
          ["Reverse primer", "10 µM", "0.5 µM", ""],
          ["Polymerase mix", "2×", "1×", "12.5"],
          ["Nuclease-free water", "", "", ""],
        ]
      ),
      h3("Cycling"),
      sheet(
        [
          { title: "Step", type: "text" },
          { title: "Temp °C", type: "number" },
          { title: "Time", type: "text" },
          { title: "Cycles", type: "number" },
        ],
        [
          ["Initial denaturation", "95", "3:00", "1"],
          ["Denaturation", "95", "0:30", ""],
          ["Annealing", "60", "0:30", "30"],
          ["Extension", "72", "1:00", ""],
          ["Final extension", "72", "5:00", "1"],
        ]
      ),
      h3("Steps"),
      tasks(["Thaw reagents on ice", "Prepare master mix", "Aliquot into tubes, add template", "Run cycling program", "Check product on gel"]),
      h3("Notes"),
      para(),
    ],
  },
  {
    title: "Purification protocol",
    icon: Droplets,
    body: () => [
      h3("Buffers"),
      sheet(
        [
          { title: "Buffer", type: "text" },
          { title: "Composition", type: "text" },
          { title: "Vol mL", type: "number" },
        ],
        [
          ["Lysis", "50 mM Tris pH 8, 300 mM NaCl", ""],
          ["Wash", "… + 20 mM imidazole", ""],
          ["Elution", "… + 250 mM imidazole", ""],
        ]
      ),
      h3("Steps"),
      tasks(["Lyse cells", "Clarify lysate (spin)", "Bind to resin", "Wash", "Elute", "Run SDS-PAGE", "Concentrate / buffer-exchange"]),
      h3("Yield / Notes"),
      para(),
    ],
  },
  {
    title: "Crystallization screen",
    icon: Gem,
    body: () => [
      h3("Protein"),
      sheet(
        [
          { title: "Construct", type: "text" },
          { title: "Conc. mg/mL", type: "number" },
          { title: "Buffer", type: "text" },
        ],
        [["", "", ""]]
      ),
      h3("Screen"),
      sheet(
        [
          { title: "Well", type: "text" },
          { title: "Condition", type: "text" },
          { title: "Ratio", type: "text" },
          { title: "Result", type: "text" },
        ],
        [
          ["A1", "", "1:1", ""],
          ["A2", "", "1:1", ""],
          ["A3", "", "1:1", ""],
        ]
      ),
      h3("Steps"),
      tasks(["Set up drops", "Seal & incubate", "Score at 24h", "Score at 1 week", "Fish crystals / optimize"]),
      h3("Notes"),
      para(),
    ],
  },
  {
    title: "Binding assay",
    icon: Activity,
    body: () => [
      h3("Samples"),
      sheet(
        [
          { title: "Sample", type: "text" },
          { title: "Ligand", type: "text" },
          { title: "Conc. µM", type: "number" },
          { title: "Result", type: "number" },
          { title: "Notes", type: "text" },
        ],
        [
          ["", "", "", "", ""],
          ["", "", "", "", ""],
          ["", "", "", "", ""],
        ]
      ),
      h3("Steps"),
      tasks(["Prepare dilution series", "Mix protein + ligand", "Incubate", "Measure", "Fit curve / record Kd or IC50"]),
      h3("Notes"),
      para(),
    ],
  },
  {
    title: "SDS-PAGE",
    icon: Table2,
    body: () => [
      h3("Gel"),
      sheet(
        [
          { title: "Component", type: "text" },
          { title: "Resolving mL", type: "number" },
          { title: "Stacking mL", type: "number" },
        ],
        [
          ["30% acrylamide", "3.3", "0.83"],
          ["1.5 M Tris pH 8.8", "2.5", ""],
          ["0.5 M Tris pH 6.8", "", "1.25"],
          ["10% SDS", "0.1", "0.05"],
          ["10% APS", "0.1", "0.05"],
          ["TEMED", "0.008", "0.005"],
          ["Water", "3.9", "2.8"],
        ]
      ),
      h3("Run"),
      sheet(
        [
          { title: "Stage", type: "text" },
          { title: "Voltage", type: "number" },
          { title: "Time", type: "text" },
        ],
        [
          ["Stacking", "80", "~30 min"],
          ["Resolving", "120", "~60 min"],
        ]
      ),
      h3("Steps"),
      tasks(["Cast gels", "Prepare samples + loading dye", "Boil 5 min, spin down", "Load + run", "Stain / transfer", "Image"]),
      h3("Notes"),
      para(),
    ],
  },
  {
    title: "Transformation",
    icon: Dna,
    body: () => [
      h3("Reaction"),
      sheet(
        [
          { title: "Component", type: "text" },
          { title: "Amount", type: "text" },
        ],
        [
          ["Competent cells", "50 µL"],
          ["Plasmid / ligation", "1–5 µL"],
          ["SOC recovery", "250–950 µL"],
        ]
      ),
      h3("Steps"),
      tasks([
        "Thaw cells on ice",
        "Add DNA, ice 20–30 min",
        "Heat shock 42 °C 45 s",
        "Ice 2 min",
        "Recover in SOC 37 °C 45–60 min",
        "Plate on selective agar",
        "Incubate ON 37 °C",
      ]),
      h3("Notes"),
      para(),
    ],
  },
  {
    title: "Cell culture passage",
    icon: Droplets,
    body: () => [
      h3("Culture"),
      sheet(
        [
          { title: "Field", type: "text" },
          { title: "Value", type: "text" },
        ],
        [
          ["Cell line", ""],
          ["Passage #", ""],
          ["Split ratio", "1:10"],
          ["Media", ""],
        ]
      ),
      h3("Steps"),
      tasks(["Warm media/PBS/trypsin 37 °C", "Aspirate, wash PBS", "Trypsinize", "Neutralize + count", "Seed at split ratio", "Incubate 37 °C 5% CO₂"]),
      h3("Notes"),
      para(),
    ],
  },
  {
    title: "Miniprep",
    icon: FlaskConical,
    body: () => [
      h3("Sample"),
      sheet(
        [
          { title: "Culture", type: "text" },
          { title: "Vol mL", type: "number" },
          { title: "Plasmid", type: "text" },
        ],
        [["", "3", ""]]
      ),
      h3("Steps"),
      tasks([
        "Pellet culture",
        "Resuspend (P1 + RNase)",
        "Lyse (P2) — 5 min max",
        "Neutralize (N3), spin",
        "Bind to column, wash PE",
        "Elute in EB/water",
        "Measure conc. (OD260 block)",
      ]),
      h3("Yield"),
      para(),
    ],
  },
]

/* ─── slash command items ─── */

const CALC_ITEMS: { id: string; label: string; icon: SlashItem["icon"] }[] = [
  { id: "dilution", label: "Dilution C₁V₁=C₂V₂", icon: Beaker },
  { id: "molarity", label: "Molarity / mass", icon: FlaskConical },
  { id: "serial", label: "Serial dilution", icon: Droplets },
  { id: "mastermix", label: "PCR master mix", icon: Dna },
  { id: "od", label: "OD260 concentration", icon: Activity },
  { id: "tm", label: "Primer Tm", icon: Gem },
  { id: "convert", label: "Unit converter", icon: Calculator },
]

const newEntry = (editor: any) => {
  const stamp = new Date().toLocaleString("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  })
  return editor
    .chain()
    .focus()
    .insertContent([
      { type: "horizontalRule" },
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: `Entry — ${stamp}` }] },
      { type: "paragraph" },
    ])
    .run()
}

const SLASH_ITEMS: SlashItem[] = [
  { title: "New entry", subtitle: "Dated entry header", icon: CalendarPlus, action: (e: any) => newEntry(e) },
  { title: "Table", subtitle: "Plain 3×3 text table", icon: Table2, action: (e: any) => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
  { title: "Table (file)", subtitle: "Render a CSV/TSV/JSON file", icon: FileSpreadsheet, action: (e: any) => e.chain().focus().insertContent({ type: "fileTable" }).run() },
  { title: "Image", subtitle: "Embed an image file", icon: ImageIcon, action: (e: any) => e.chain().focus().insertContent({ type: "nbkImage" }).run() },
  { title: "Structure", subtitle: "PDB/mmCIF in the NGL viewer", icon: FlaskConical, action: (e: any) => e.chain().focus().insertContent({ type: "nbkStructure" }).run() },
  { title: "SQL query", subtitle: "Query files with SQL (read-only)", icon: Database, action: (e: any) => e.chain().focus().insertContent({ type: "queryBlock" }).run() },
  { title: "CSV → Database", subtitle: "Materialize files into a .db", icon: FileDown, action: (e: any) => e.chain().focus().insertContent({ type: "dbImport" }).run() },
  { title: "Datasheet", subtitle: "Typed editable table", icon: Table2, action: (e: any) => e.chain().focus().insertContent({ type: "datasheet" }).run() },
  { title: "Checklist", subtitle: "Checkbox task list", icon: ListChecks, action: (e: any) => e.chain().focus().insertContent(tasks(["", "", ""])).run() },
  { title: "Buffer recipe", subtitle: "Weigh-out table from a recipe library", icon: Beaker, action: (e: any) => e.chain().focus().insertContent({ type: "bufferBlock" }).run() },
  { title: "Timer", subtitle: "Countdown timer", icon: Timer, action: (e: any) => e.chain().focus().insertContent({ type: "timerBlock" }).run() },
  { title: "Sequence", subtitle: "FASTA viewer with stats", icon: Dna, action: (e: any) => e.chain().focus().insertContent({ type: "sequenceBlock" }).run() },
  { title: "Divider", subtitle: "Horizontal rule", icon: Minus, action: (e: any) => e.chain().focus().setHorizontalRule().run() },
  ...CALC_ITEMS.map((c) => ({
    title: `Calc: ${c.label}`,
    subtitle: "Bench calculator — inputs saved in the notebook",
    icon: c.icon,
    action: (e: any) => e.chain().focus().insertContent({ type: "calcBlock", attrs: { calc: c.id } }).run(),
  })),
  ...PROTOCOLS.map((p) => ({
    title: `Protocol: ${p.title}`,
    subtitle: "Insert a ready-to-fill protocol entry",
    icon: p.icon,
    action: (e: any) => insertTemplate(e, p.title, p.body()),
  })),
]

/* ─── suggestion extensions ─── */

export const SlashCommands = Extension.create({
  name: "nbkSlashCommands",
  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        pluginKey: new PluginKey("nbkSlash"),
        char: "/",
        startOfLine: false,
        items: ({ query }: { query: string }) =>
          SLASH_ITEMS.filter((i) => i.title.toLowerCase().includes(query.toLowerCase())),
        command: ({ editor, range, props }: any) => {
          editor.chain().focus().deleteRange(range).run()
          props.action?.(editor)
        },
        render: renderSlashMenu,
      }),
    ]
  },
})

export const FileMentions = Extension.create({
  name: "nbkFileMentions",
  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        pluginKey: new PluginKey("nbkMention"),
        char: "@",
        items: async ({ query }: { query: string }) => {
          if (!query || query.length < 1) return []
          const results = await searchFiles(query, 15).catch(() => [])
          return (results || [])
            .filter((r) => r.type !== "directory")
            .slice(0, 8)
            .map((r) => ({
              title: r.name || r.path.split("/").pop() || r.path,
              subtitle: r.path,
              path: r.path,
            }))
        },
        command: ({ editor, range, props }: any) => {
          editor.chain().focus().deleteRange(range).run()
          if (props.path) insertBlockForFile(editor, props.path)
        },
        render: renderSlashMenu,
      }),
    ]
  },
})

/* Backspace deletes whole tables — PM's default can't merge a textblock
 * into an atom/table node, so Backspace right after a table silently
 * did nothing. Two cases: a NodeSelection already on the table, and
 * cursor at offset 0 of an empty textblock whose previous sibling is
 * a table-like block. */
const TableBackspace = Extension.create({
  name: "tableBackspace",
  addKeyboardShortcuts() {
    const TABLEISH = new Set(["table", "datasheet", "fileTable"])
    const deleteTableBefore = (editor: any) => {
      const { selection, doc } = editor.state
      if (!selection.empty) return false
      const $a = selection.$anchor
      if ($a.parentOffset !== 0 || $a.parent.content.size !== 0) return false
      const $b = doc.resolve($a.before($a.depth))
      const node = $b.nodeBefore
      if (!node || !TABLEISH.has(node.type.name)) return false
      return editor.chain().command(({ tr, dispatch }: { tr: any; dispatch?: any }) => {
        if (dispatch) tr.delete($b.pos - node.nodeSize, $b.pos)
        return true
      }).run()
    }
    return {
      Backspace: ({ editor }) => {
        const sel = editor.state.selection
        if (sel instanceof NodeSelection && TABLEISH.has(sel.node.type.name)) {
          editor.commands.deleteSelection()
          return true
        }
        return deleteTableBefore(editor)
      },
    }
  },
})

/* Card blocks are draggable atom nodes — PM puts draggable="true" on
 * the whole card, so a mousedown+1px move anywhere inside starts an
 * HTML5 drag: text selection inside data regions turns into a block
 * drag and clicks there get suppressed. draggable="false" on a child
 * doesn't help (drag-source resolution just walks up to the card).
 * So: record whether the initiating mousedown was inside a
 * [data-nodrag] region, and cancel the dragstart when it was. The
 * card still drags normally from the header/grip. */
const NoDragRegions = Extension.create({
  name: "nbkNoDragRegions",
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey("nbkNoDragRegions"),
      view(view) {
        let fromRegion = false
        /* capture on view.dom: the region's own React capture handler
         * stops propagation before bubble listeners would ever run */
        const down = (e: MouseEvent) => {
          fromRegion = !!(e.target as Element | null)?.closest?.("[data-nodrag]")
        }
        const clear = () => { fromRegion = false }
        const start = (e: DragEvent) => {
          if (!fromRegion) return
          fromRegion = false
          e.preventDefault()
          /* keep PM's own dragstart handler from registering a drag
           * (view.dragging) for a gesture that isn't one */
          e.stopPropagation()
        }
        view.dom.addEventListener("mousedown", down, true)
        view.dom.addEventListener("mouseup", clear, true)
        view.dom.addEventListener("dragstart", start, true)
        return {
          destroy() {
            view.dom.removeEventListener("mousedown", down, true)
            view.dom.removeEventListener("mouseup", clear, true)
            view.dom.removeEventListener("dragstart", start, true)
          },
        }
      },
    })]
  },
})

export const nbkExtensions = () => [
  /* @tiptap/markdown: pasted markdown (**, *, #, -, tables) converts
   * to rich content on paste instead of staying literal, and adds
   * editor.markdown for md ⇄ doc interop */
  Markdown,
  FileTable,
  NbkImage,
  NbkStructure,
  NbkHiglass,
  NbkNodeOutput,
  QueryBlock,
  DbImport,
  Datasheet,
  CalcBlock,
  BufferBlock,
  TimerBlock,
  SequenceBlock,
  NbkColumns,
  NbkColumn,
  EntityChip,
  TaskList,
  TaskItem.configure({ nested: true }),
  // plain text tables — what an agent's markdown table or pasted HTML
  // becomes; the typed/editable one is still the Datasheet block
  Table.configure({ resizable: false }),
  TableRow,
  TableHeader,
  TableCell,
  // cells holding a complete JSON object/array get a {} toggle that
  // shows the pretty-printed value inside the cell (json-cells.ts)
  JsonCells,
  NoDragRegions,
  SlashCommands,
  FileMentions,
  ColumnDrop,
  TableBackspace,
]
