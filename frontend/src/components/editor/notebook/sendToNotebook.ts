/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/**
 * sendToNotebook — append blocks to a .nbk file from outside the notebook
 * editor (e.g. the flow canvas "Send output to notebook" action).
 *
 * If the target notebook is open in an editor, blocks are inserted through the
 * editor itself (the workbench buffer persists them — single writer, no file
 * races). Otherwise the .nbk JSON envelope is read, appended, and written back.
 */

import type { Editor } from "@tiptap/react"
import { api, apiBase, authToken, type OrchNodeOutput } from "@/lib/api"
import { saveTab } from "@/lib/editor-bridge"
import { fileTabId } from "@/lib/workbench"

/* ─── open-editor registry — keyed `${ws}:${path}` ─── */

const openEditors = new Map<string, Editor>()
const keyOf = (ws: string, filePath: string) => `${ws}:${filePath}`

export function registerOpenNotebook(ws: string, filePath: string, editor: Editor) {
  openEditors.set(keyOf(ws, filePath), editor)
}
export function unregisterOpenNotebook(ws: string, filePath: string, editor: Editor) {
  if (openEditors.get(keyOf(ws, filePath)) === editor) openEditors.delete(keyOf(ws, filePath))
}

/* Cross-window hand-off — the registry above is per-window, so a notebook
 * open in a detached window is invisible to the canvas window. The sender
 * broadcasts the append; the window that owns the editor inserts + saves
 * and acks. No ack → nobody has it open → the disk append below. */
type AppendMsg =
  | { t: "append"; id: string; ws: string; path: string; blocks: any[] }
  | { t: "ack"; id: string }

const appendChan: BroadcastChannel | null =
  typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("sorcery:nbk-append") : null

if (appendChan) {
  appendChan.onmessage = async (e: MessageEvent<AppendMsg>) => {
    const m = e.data
    if (m?.t !== "append") return
    const ed = openEditors.get(keyOf(m.ws, m.path))
    if (!ed || ed.isDestroyed) return
    ed.chain().insertContentAt(ed.state.doc.content.size, m.blocks).run()
    try {
      await saveTab(fileTabId(m.ws, m.path))
      appendChan.postMessage({ t: "ack", id: m.id } satisfies AppendMsg)
    } catch { /* no ack → sender falls back to disk */ }
  }
}
if (import.meta.hot) import.meta.hot.dispose(() => appendChan?.close())

function appendViaOtherWindow(ws: string, path: string, blocks: any[], timeoutMs = 1500): Promise<boolean> {
  if (!appendChan) return Promise.resolve(false)
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return new Promise((resolve) => {
    const onAck = (e: MessageEvent<AppendMsg>) => {
      if (e.data?.t === "ack" && e.data.id === id) done(true)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    const ch = new BroadcastChannel("sorcery:nbk-append")
    const done = (ok: boolean) => {
      clearTimeout(timer)
      ch.close()
      resolve(ok)
    }
    ch.onmessage = onAck
    ch.postMessage({ t: "append", id, ws, path, blocks } satisfies AppendMsg)
  })
}

/* ─── helpers ─── */

const h2 = (t: string) => ({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: t }] })
const para = (t = "") => ({ type: "paragraph", content: t ? [{ type: "text", text: t }] : [] })
const codeBlock = (t: string) => ({ type: "codeBlock", content: [{ type: "text", text: t }] })
const sheet = (cols: string[], rows: string[][]) => ({
  type: "datasheet",
  attrs: { columns: cols.map((title) => ({ title, type: "text" })), rows },
})

const textOf = (c: any): string =>
  typeof c === "string" ? c : c?.text ?? c?.html ?? JSON.stringify(c, null, 2) ?? ""

function htmlToText(html: string): string {
  try {
    return new DOMParser().parseFromString(html, "text/html").body.textContent?.trim() || ""
  } catch {
    return ""
  }
}

/** Parse an HTML table into datasheet columns + rows. */
function htmlTableToSheet(html: string): { cols: string[]; rows: string[][] } | null {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html")
    const table = doc.querySelector("table")
    if (!table) return null
    const cols = [...table.querySelectorAll("thead th")].map((th) => th.textContent?.trim() || "")
    const rows = [...table.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("th,td")].map((td) => td.textContent?.trim() || "")
    )
    if (!cols.length && !rows.length) return null
    const n = Math.max(cols.length, ...rows.map((r) => r.length))
    const outCols = cols.length ? cols : Array.from({ length: n }, (_, i) => `col${i + 1}`)
    return {
      cols: outCols,
      rows: rows.slice(0, 200).map((r) => Array.from({ length: outCols.length }, (_, i) => r[i] ?? "")),
    }
  } catch {
    return null
  }
}

/**
 * Convert flow-canvas unified_outputs into notebook blocks (snapshot — flow
 * outputs live in memory, not on disk, so live-mode blocks are impossible).
 */
export function flowOutputsToBlocks(title: string, outputs: any[]): any[] {
  const stamp = new Date().toLocaleString("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  })
  const blocks: any[] = [{ type: "horizontalRule" }, h2(`Output — ${title} — ${stamp}`)]
  const sorted = [...(outputs || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))

  // Bash/python log nodes emit one `text` output per stdout line — collect
  // runs of them into a single code block so the notebook gets one
  // terminal-style block instead of one block per line.
  let textBuf: string[] = []
  const flushText = () => {
    if (textBuf.length) {
      blocks.push(codeBlock(textBuf.join("\n")))
      textBuf = []
    }
  }

  for (const o of sorted) {
    const c: any = o?.content ?? o
    if (o?.type === "text") {
      const s = typeof c === "string" ? c : JSON.stringify(c, null, 2)
      if (s && s !== "null") textBuf.push(s)
      continue
    }
    flushText()
    switch (o?.type) {
      case "dataframe": {
        const t = htmlTableToSheet(c?.html || "")
        blocks.push(t ? sheet(t.cols, t.rows) : codeBlock(c?.text || "[dataframe]"))
        break
      }
      case "error":
        blocks.push(codeBlock(o.traceback || textOf(c)))
        break
      case "rich": {
        const txt = htmlToText(c?.html || "")
        blocks.push(txt ? para(txt) : para("[rich output]"))
        break
      }
      case "ngl": {
        const spec = c?.spec ?? (c && (c.structures || c.file_url) ? c : null)
        const st = spec?.structures?.[0]
        if (st?.pdb_id) {
          blocks.push({ type: "nbkStructure", attrs: { src: "", pdb_id: st.pdb_id, spec: null } })
        } else if (st?.file_path) {
          blocks.push({ type: "nbkStructure", attrs: { src: st.file_path, pdb_id: "", spec: null } })
        } else if (spec) {
          blocks.push({ type: "nbkStructure", attrs: { src: "", pdb_id: "", spec } })
        } else {
          blocks.push(para("[structure output — rendered in the flow canvas]"))
        }
        break
      }
      case "image": {
        const m = typeof c?.html === "string" ? c.html.match(/src="(data:image\/[^"]+)"/) : null
        const dataUrl = m?.[1] ?? (typeof c?.src === "string" ? c.src : null)
        blocks.push(dataUrl ? { type: "nbkImage", attrs: { src: dataUrl } } : para("[image output]"))
        break
      }
      case "higlass": {
        const vc = c?.viewconf ?? c?.content?.viewconf ?? null
        blocks.push(vc
          ? { type: "nbkHiglass", attrs: { viewconf: vc, view_state: null } }
          : para("[higlass output — rendered in the flow canvas]"))
        break
      }
      case "dict":
      case "list":
      default: {
        const s = typeof c === "string" ? c : JSON.stringify(c, null, 2)
        if (s && s !== "null") blocks.push(codeBlock(s))
      }
    }
  }
  flushText()
  blocks.push(para())
  return blocks
}

const MAX_TEXT = 20_000

/** Live state pulled from the viewer surface at send time — the spec
 *  artifact only carries run outputs; binding sites, repr/color tweaks,
 *  visibility and the camera live in the mounted viewer. */
export type LiveView = {
  orientation?: number[] | null
  scene_bg?: string
  structures?: {
    name?: string
    visible?: boolean
    representation?: string
    color_scheme?: string
    sites_on?: boolean
    site_compound?: string
    filter_sele?: string
  }[]
}

/* display fields a snapshot folds back into each spec entry — they
 * round-trip through NGLStructureEntry so the notebook block re-renders
 * exactly what the user was looking at */
const LIVE_ENTRY_KEYS = [
  "visible", "representation", "color_scheme",
  "sites_on", "site_compound", "filter_sele",
] as const

/**
 * Sorcery node outputs (committed artifacts, as the node card shows them)
 * → notebook blocks. Snapshot semantics: viewer specs become native
 * structure / genome-browser blocks carrying the full spec, everything
 * else becomes text. `logs` (the node's stdout tail) rides as one code block.
 * `live` folds the mounted viewer's current state into the spec — what
 * the user sees is what the block captures.
 */
export function nodeOutputsToBlocks(
  title: string,
  outputs: OrchNodeOutput[] = [],
  logs: string[] = [],
  live?: LiveView | null,
  images: Record<string, string> = {}
): any[] {
  const stamp = new Date().toLocaleString("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  })
  const blocks: any[] = [{ type: "horizontalRule" }, h2(`Output — ${title} — ${stamp}`)]
  for (const o of outputs) {
    const v: any = o.value
    if (o.preview) {
      const cell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v))
      blocks.push(para(`${o.port} (${o.preview.shape[0]} rows × ${o.preview.shape[1]} cols)`),
        sheet(o.preview.cols, o.preview.rows.map((r) => r.map(cell))))
    } else if (o.mime?.startsWith("image/")) {
      const src = images[o.artifact_id]
      blocks.push(src ? { type: "nbkImage", attrs: { src } } : para(`${o.port} (${o.dtype}): image unavailable`))
    } else if (o.dtype === "view:ngl" && v && typeof v === "object") {
      const { __ngl__: _m, ...spec } = v
      // fold the mounted viewer's per-structure display state back into
      // the committed spec — sites/filters/reprs changed after the run
      // only exist in the live viewer, not the artifact
      if (live?.structures?.length && Array.isArray(spec.structures)) {
        spec.structures = (spec.structures as Record<string, unknown>[]).map(
          (s, i) => {
            const liveS = live.structures![i]
            if (!liveS) return s
            const merged = { ...s }
            for (const k of LIVE_ENTRY_KEYS)
              if (liveS[k] !== undefined) (merged as any)[k] = liveS[k]
            return merged
          }
        )
      }
      const viewState = live?.orientation ? { orientation: live.orientation } : null
      blocks.push({ type: "nbkStructure", attrs: { src: "", pdb_id: "", spec, view_state: viewState } })
    } else if (o.dtype === "view:higlass" && v?.viewconf) {
      blocks.push({ type: "nbkHiglass", attrs: { viewconf: v.viewconf, view_state: null } })
    } else if (v !== undefined && v !== null) {
      const text = typeof v === "string" ? v : JSON.stringify(v, null, 2)
      blocks.push(para(`${o.port} (${o.dtype})`), codeBlock(text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n… truncated" : text))
    } else if (o.path) {
      blocks.push(para(`${o.port} (${o.dtype}): ${o.path}`))
    }
  }
  if (logs.length) blocks.push(codeBlock(logs.join("\n").slice(-MAX_TEXT)))
  blocks.push(para())
  return blocks
}

/** Image outputs → data URLs, so a snapshot block carries the pixels in
 *  the .nbk itself (run artifacts can be deleted later). */
export async function fetchOutputImages(outputs: OrchNodeOutput[] = []): Promise<Record<string, string>> {
  const t = authToken.get()
  const out: Record<string, string> = {}
  await Promise.all(outputs.filter((o) => o.mime?.startsWith("image/")).map(async (o) => {
    try {
      const r = await fetch(`${apiBase()}/api/orch/artifacts/${encodeURIComponent(o.artifact_id)}/raw`, {
        headers: t ? { Authorization: `Bearer ${t}` } : {},
      })
      if (!r.ok) return
      const blob = await r.blob()
      out[o.artifact_id] = await new Promise<string>((res, rej) => {
        const fr = new FileReader()
        fr.onload = () => res(String(fr.result))
        fr.onerror = () => rej(fr.error)
        fr.readAsDataURL(blob)
      })
    } catch { /* leaves the placeholder paragraph */ }
  }))
  return out
}

/** A live reference to a node's output — re-reads the node's latest run. */
export function nodeOutputLiveBlock(
  ws: string, path: string, nodeId: string, title: string,
  outputs: OrchNodeOutput[] = []
): any[] {
  return [
    { type: "horizontalRule" },
    {
      type: "nbkNodeOutput",
      attrs: { ws, path, node_id: nodeId, title, mode: "live", snapshot: outputs.length ? outputs : null },
    },
    para(),
  ]
}

/** Insert blocks at the end of the target .nbk — live via an open editor
 *  (this window or another), else disk append. Resolves to where it landed. */
export async function appendToNotebook(
  ws: string, filePath: string, blocks: any[]
): Promise<"local" | "other-window" | "disk"> {
  const ed = openEditors.get(keyOf(ws, filePath))
  if (ed && !ed.isDestroyed) {
    ed.chain().insertContentAt(ed.state.doc.content.size, blocks).run()
    // the insert lands in the editor's dirty buffer — "copied to work.
    // nbk" must be true of the FILE, not just the open tab: push the
    // live doc through the registered serializer + etag-guarded save
    // (same path Ctrl+S takes) so the block is actually persisted
    await saveTab(fileTabId(ws, filePath))
    return "local"
  }
  if (await appendViaOtherWindow(ws, filePath, blocks)) return "other-window"
  const fc = await api.readFile(ws, filePath)
  let env: any = {}
  try { env = JSON.parse(fc.content || "{}") } catch {}
  const doc = env?.doc?.type === "doc" ? env.doc : env?.type === "doc" ? env : { type: "doc", content: [] }
  doc.content = [...(doc.content || []), ...blocks]
  const out = env?.doc
    ? { ...env, doc, updated: new Date().toISOString() }
    : {
        format: "sorcery-studio/notebook",
        version: 1,
        title: filePath.split("/").pop(),
        updated: new Date().toISOString(),
        doc,
      }
  await api.writeFile(ws, filePath, JSON.stringify(out, null, 2), fc.etag)
  return "disk"
}

/** List .nbk/.nbook files in the workspace for the picker dialog. */
export async function listNotebooks(ws: string): Promise<{ name: string; path: string }[]> {
  const [nbk, nbook] = await Promise.all([
    api.searchFiles(ws, ".nbk", 50).catch(() => []),
    api.searchFiles(ws, ".nbook", 50).catch(() => []),
  ])
  const seen = new Set<string>()
  return [...(nbk || []), ...(nbook || [])]
    .filter((r) => /\.(nbk|nbook)$/i.test(r.path))
    .filter((r) => !seen.has(r.path) && seen.add(r.path))
    .map((r) => ({ name: r.name || r.path.split("/").pop() || r.path, path: r.path }))
}
