/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useState, type CSSProperties } from "react"
import { NodeViewWrapper } from "@tiptap/react"
import {
  Database, FileSpreadsheet, FlaskConical, GripVertical,
  Image as ImageIcon, Loader2, Lock, LockOpen, Play, RefreshCw, Table2,
  Plus, X, LayoutGrid,
} from "lucide-react"
import {
  dbQuery, dbImport, dbSchema, downloadFile, nbkCtx, resolveSrc, relativize,
  normalizeSrcInput, tableNameFor,
} from "./api"
import type { QueryResult } from "./api"
import { NGLViewer, workspaceFileUrl } from "../canvas/viewers/ngl-viewer"
import { ViewerOutput, viewerSpecOf } from "../canvas/viewers/viewer-output"
import { api, type OrchNodeOutput } from "@/lib/api"
import { asTable, CellJson, DataTable, ImageOutputs, RouterDecision, TableOutputs } from "../canvas/node-output"
import { HiGlassViewer } from "../canvas/viewers/higlass-viewer"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table"

/* ─── shared bits ─── */

const cardCls =
  "my-3 select-none overflow-hidden rounded-lg border border-border bg-card shadow-sm"

const headerCls =
  "flex h-8 items-center gap-2 border-b border-border bg-muted/50 px-2.5 text-[11px] font-medium text-muted-foreground"

const inputCls = "h-7 min-w-0 flex-1 px-2 font-mono text-[11px]"

const errCls =
  "border-t border-border bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"

/* Visual affordance for block drag — data-drag-handle on the card
 * already makes the wrapper the drag source; the grip just shows it. */
export function BlockGrip() {
  return (
    <GripVertical className="-ml-1 h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/40" />
  )
}

function SrcInput({ value, placeholder, onCommit }: { value: string; placeholder: string; onCommit: (v: string) => void }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <Input
      className={inputCls}
      placeholder={placeholder}
      title={value}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === "Enter") onCommit(v)
      }}
      onBlur={() => v !== value && onCommit(v)}
    />
  )
}

/* Shows the tables inside an attached .db source so users know what to query. */
function DbSourceHint({ src }: { src: string }) {
  const [info, setInfo] = useState<{ tables: string[] } | null>(null)
  const abs = resolveSrc(src)
  const isDb = /\.(db|sqlite|sqlite3)$/i.test(abs)
  useEffect(() => {
    setInfo(null)
    if (!isDb || !abs) return
    let on = true
    dbSchema(abs).then((t) => on && setInfo({ tables: Object.keys(t) })).catch(() => {})
    return () => { on = false }
  }, [abs, isDb])
  if (!isDb || !info) return null
  const alias = tableNameFor(abs)
  return (
    <div className="px-1 pb-0.5 font-mono text-[9.5px] text-muted-foreground">
      attached as schema <span className="text-foreground/80">{alias}</span> — tables: {info.tables.length ? info.tables.join(", ") : "(none)"}
      {info.tables.length > 0 && <> — query e.g. <span className="text-foreground/80">SELECT * FROM {alias}."{info.tables[0]}"</span></>}
    </div>
  )
}

function ResultTable({ result }: { result: QueryResult }) {
  if (!result.columns.length) {
    return <div className="px-2.5 py-2 text-[11px] text-muted-foreground">No columns returned.</div>
  }
  return (
    <div>
      {/* select-text re-enables text selection inside the card's
       * select-none; the capture-swallow + user-drag:none keep a
       * mousedown-drag from becoming a block drag — it selects cell
       * text instead */}
      <div
        className="max-h-72 select-text overflow-auto"
        draggable={false}
        data-nodrag
        style={{ WebkitUserDrag: "none" } as CSSProperties}
        onMouseDownCapture={(e) => e.stopPropagation()}
        /* PM's copy handler would serialize ITS selection — swallow so
         * Ctrl+C copies the native text selection inside the table */
        onCopyCapture={(e) => e.stopPropagation()}
        onCutCapture={(e) => e.stopPropagation()}
      >
        <Table>
          <TableHeader className="sticky top-0 z-10 bg-muted">
            <TableRow className="hover:bg-transparent">
              {result.columns.map((c, i) => (
                <TableHead key={i} className="h-7 whitespace-nowrap px-2 text-[10px] font-semibold">{c}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {result.rows.map((r, ri) => (
              <TableRow key={ri} className="odd:bg-muted/20">
                {r.map((cell, ci) => (
                  <TableCell key={ci} className="max-w-[220px] truncate whitespace-nowrap px-2 py-0.5 text-[11px]" title={String(cell ?? "")}>
                    {cell === null
                      ? <span className="italic text-muted-foreground/60">null</span>
                      : <CellJson raw={String(cell)}>{String(cell)}</CellJson>}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center justify-between border-t border-border bg-muted/30 px-2 py-1 text-[9px] text-muted-foreground">
        <span>{result.row_count} rows{result.truncated ? " (truncated)" : ""}</span>
        <span>{result.columns.length} columns</span>
      </div>
    </div>
  )
}

function ModeToggle({ mode, onChange }: { mode: string, onChange: (m: string) => void }) {
  return (
    <span className="ml-auto flex h-6 items-center rounded-md border border-border">
      {(["live", "snapshot"] as const).map((m) => (
        <button
          key={m}
          type="button"
          className={`h-5 px-2 text-[10px] first:rounded-l-md last:rounded-r-md ${
            mode === m ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground"
          }`}
          title={m === "live" ? "Re-render from the current file contents" : "Freeze the current result into the notebook"}
          /* inside the draggable card a mousedown+move starts an HTML5
           * drag and the click is suppressed — preventDefault keeps it
           * a click */
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onChange(m)}
        >
          {m}
        </button>
      ))}
    </span>
  )
}

/* Viewer lock — a stray scroll/drag over an embedded NGL or HiGlass
 * rotates the molecule / moves the genome view. Locked (the default) =
 * pointer events pass straight through to the page, so scrolling the
 * notebook just scrolls; unlock to interact. Persisted as a block attr
 * (`locked` missing = locked, so old files gain the protection). */
function LockToggle({ locked, onChange }: { locked: boolean; onChange: (v: boolean) => void }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className="ml-auto h-5 w-5"
      title={locked ? "View locked — click to rotate, zoom or edit" : "Lock the view — scroll and drag pass through"}
      /* the card is a drag handle on a draggable atom node — swallow
       * mousedown in capture so PM never starts drag-tracking, and
       * preventDefault so the browser can't start an HTML5 drag either
       * (a drag-start suppresses the click). It must live in the
       * CAPTURE handler: stopPropagation kills the native event at the
       * React root, so a bubble-phase onMouseDown would never run */
      onMouseDownCapture={(e) => { e.stopPropagation(); e.preventDefault() }}
      onClick={() => onChange(!locked)}
    >
      {/* pointer-events-none so the click target is the BUTTON itself —
       *  Tiptap's stopEvent only ignores button targets, not svg icons */}
      {locked ? (
        <Lock className="pointer-events-none h-3 w-3" />
      ) : (
        <LockOpen className="pointer-events-none h-3 w-3" />
      )}
    </Button>
  )
}

/* ─── /table — CSV/data file rendered as a table ─── */

export function FileTableView({ node, updateAttributes }: any) {
  const src: string = node.attrs.src || ""
  const mode: string = node.attrs.mode || "live"
  const snapshot: QueryResult | null = node.attrs.snapshot || null
  const [result, setResult] = useState<QueryResult | null>(snapshot)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = useCallback(async () => {
    if (!src) return
    setBusy(true); setError(null)
    try {
      const abs = resolveSrc(src)
      const r = await dbQuery(`SELECT * FROM "${tableNameFor(abs)}"`, [abs], 200)
      setResult(r)
      if (mode === "snapshot") updateAttributes({ snapshot: r })
    } catch (e: any) {
      setError(e?.message || "Failed to load table")
    } finally {
      setBusy(false)
    }
  }, [src, mode, updateAttributes])

  useEffect(() => {
    if (src && mode === "live") run()
    else if (src && !result && !snapshot) run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src])

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <FileSpreadsheet className="h-3 w-3 text-muted-foreground" />
        <SrcInput value={src} placeholder="path/to/file.csv" onCommit={(v) => updateAttributes({ src: normalizeSrcInput(v) })} />
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : (
          <Button type="button" variant="outline" size="icon" className="h-6 w-6" onClick={run} title="Reload"><RefreshCw className="h-2.5 w-2.5" /></Button>
        )}
        <ModeToggle mode={mode} onChange={(m) => {
          updateAttributes({ mode: m, ...(m === "snapshot" && result ? { snapshot: result } : {}) })
          if (m === "live") run()
        }} />
      </div>
      {error && <div className={errCls}>{error}</div>}
      {result && <ResultTable result={mode === "snapshot" ? (snapshot || result) : result} />}
      {!result && !error && src && !busy && <div className="px-2.5 py-2 text-[11px] text-muted-foreground">Loading…</div>}
      {!src && <div className="px-2.5 py-2 text-[11px] text-muted-foreground">Enter a CSV/TSV path relative to this notebook.</div>}
    </NodeViewWrapper>
  )
}

/* ─── /image ─── */

export function NbkImageView({ node, updateAttributes }: any) {
  const src: string = node.attrs.src || ""
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let objectUrl: string | null = null
    setError(null); setUrl(null)
    if (src) {
      if (src.startsWith("data:") || src.startsWith("http")) { setUrl(src); return }
      (async () => {
        try {
          const blob = await downloadFile(resolveSrc(src))
          objectUrl = URL.createObjectURL(blob)
          setUrl(objectUrl)
        } catch (e: any) {
          setError(e?.message || "Image not found")
        }
      })()
    }
    return () => { if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [src])

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <ImageIcon className="h-3 w-3 text-muted-foreground" />
        <SrcInput value={src} placeholder="path/to/image.png" onCommit={(v) => updateAttributes({ src: normalizeSrcInput(v) })} />
      </div>
      {error && <div className={errCls}>{error}</div>}
      {url && <img src={url} alt={src} className="block max-h-96 w-auto max-w-full mx-auto" />}
      {!src && !error && <div className="px-2.5 py-2 text-[11px] text-muted-foreground">Enter an image path relative to this notebook.</div>}
    </NodeViewWrapper>
  )
}

/* ─── /structure — NGL viewer embed ─── */

export function NbkStructureView({ node, updateAttributes }: any) {
  const src: string = node.attrs.src || ""
  const pdbId: string = node.attrs.pdb_id || ""
  const attrSpec = node.attrs.spec || null // full spec passthrough (e.g. sent from flow canvas)
  const [spec, setSpec] = useState<any>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!src || attrSpec) { setSpec(null); return }
    setError(null)
    const abs = resolveSrc(src)
    const ext = (abs.split(".").pop() || "pdb").toLowerCase()
    setSpec({ structures: [{ file_path: abs, file_type: ext, name: abs.split("/").pop() }] })
  }, [src]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!pdbId || attrSpec) return
    const id = pdbId.trim().toUpperCase()
    if (!/^[0-9A-Z]{4}$/.test(id)) return
    setSpec({ structures: [{ file_url: `https://files.rcsb.org/download/${id}.cif`, file_type: "cif", name: id, pdb_id: id }] })
  }, [pdbId]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <FlaskConical className="h-3 w-3 text-muted-foreground" />
        <SrcInput value={src} placeholder="path/to/structure.pdb/.cif" onCommit={(v) => updateAttributes({ src: normalizeSrcInput(v), pdb_id: "", spec: null })} />
        <span className="text-muted-foreground/70">or</span>
        <Input
          className={`${inputCls} max-w-[80px] uppercase`}
          placeholder="PDB ID"
          value={pdbId}
          maxLength={4}
          onChange={(e) => updateAttributes({ pdb_id: e.target.value, src: "", spec: null })}
          onKeyDown={(e) => e.stopPropagation()}
        />
        <LockToggle
          locked={node.attrs.locked !== false}
          onChange={(v) => updateAttributes({ locked: v })}
        />
      </div>
      {error && <div className={errCls}>{error}</div>}
      {(attrSpec || spec) && (
        <div className={`p-1${node.attrs.locked !== false ? " pointer-events-none" : ""}`}>
          <NGLViewer
            spec={attrSpec || spec}
            height={360}
            title={src.split("/").pop() || pdbId || "structure"}
            viewState={node.attrs.view_state}
            onViewStateChange={(s: any) => updateAttributes({ view_state: s })}
            resolveFileUrl={workspaceFileUrl(nbkCtx.ws)}
          />
        </div>
      )}
      {!src && !pdbId && !attrSpec && <div className="px-2.5 py-2 text-[11px] text-muted-foreground">Enter a structure file path or a 4-letter PDB ID.</div>}
    </NodeViewWrapper>
  )
}

/* ─── higlass — genome browser embed (sent from flow canvas) ─── */

export function NbkHiglassView({ node, updateAttributes }: any) {
  const viewconf = node.attrs.viewconf || null
  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <LayoutGrid className="h-3 w-3 text-muted-foreground" />
        <span className="text-[11px] text-muted-foreground">Genome browser (HiGlass)</span>
        <LockToggle
          locked={node.attrs.locked !== false}
          onChange={(v) => updateAttributes({ locked: v })}
        />
      </div>
      {viewconf ? (
        <div className={`p-1${node.attrs.locked !== false ? " pointer-events-none" : ""}`}>
          <HiGlassViewer
            viewconf={viewconf}
            height={420}
            className="w-full"
            viewState={node.attrs.view_state}
            onViewStateChange={(s: any) => updateAttributes({ view_state: s })}
          />
        </div>
      ) : (
        <div className="px-2.5 py-2 text-[11px] text-muted-foreground">No HiGlass viewconf — send one from the flow canvas.</div>
      )}
    </NodeViewWrapper>
  )
}

/* ─── node output — a canvas node's output, live or frozen ─── */

const NBK_MAX_DEPTH = 6
const NBK_MAX_ITEMS = 50
const NBK_LONG_STR = 160

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** String that IS serialized JSON → parsed value for the tree, else null. */
function jsonStr(v: string): unknown | null {
  const t = v.trim()
  if (!t.startsWith("{") && !t.startsWith("[")) return null
  try { return JSON.parse(t) } catch { return null }
}

/** Long strings (and strings holding serialized JSON, e.g. _prompt)
 *  collapse behind a details — preview in the summary, full text or
 *  a parsed sub-tree inside. */
function LongStr({ v }: { v: string }) {
  const parsed = jsonStr(v)
  return (
    <details>
      <summary className="cursor-pointer break-all text-muted-foreground">
        {v.slice(0, NBK_LONG_STR)}{v.length > NBK_LONG_STR ? "…" : ""}
      </summary>
      {parsed !== null ? (
        <div className="mt-0.5 border-l border-border/60 pl-2">
          <NbkValue v={parsed} depth={1} />
        </div>
      ) : (
        <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono">{v}</pre>
      )}
    </details>
  )
}

/** Designed view for a captured output value — flat dicts read as
 *  key/value rows, record arrays as a table, router verdicts as the
 *  decision card, nested shapes indent recursively. */
function NbkValue({ v, depth = 0 }: { v: unknown; depth?: number }) {
  if (v === null || v === undefined)
    return <span className="text-muted-foreground/60">—</span>
  if (typeof v === "string")
    return v.length > NBK_LONG_STR || jsonStr(v) !== null
      ? <LongStr v={v} />
      : <span className="break-all text-foreground">{v}</span>
  if (typeof v !== "object")
    return <span className="break-all text-foreground">{String(v)}</span>
  if (depth >= NBK_MAX_DEPTH)
    return (
      <pre className="whitespace-pre-wrap break-all font-mono text-muted-foreground">
        {JSON.stringify(v)}
      </pre>
    )
  const table = asTable(v)
  if (table) return <DataTable cols={table.cols} rows={table.rows} />
  if (Array.isArray(v)) {
    const shown = v.slice(0, NBK_MAX_ITEMS)
    return (
      <div>
        {shown.map((item, i) => (
          <div key={i} className="flex gap-2 py-0.5">
            <span className="w-6 shrink-0 text-right font-mono text-muted-foreground/70">{i}</span>
            <span className="min-w-0 flex-1"><NbkValue v={item} depth={depth + 1} /></span>
          </div>
        ))}
        {v.length > NBK_MAX_ITEMS && (
          <div className="py-0.5 text-muted-foreground">… {v.length - NBK_MAX_ITEMS} more items</div>
        )}
      </div>
    )
  }
  const entries = Object.entries(v)
  if (entries.length === 0) return <span className="text-muted-foreground/60">{"{}"}</span>
  return (
    <div>
      <RouterDecision value={v} />
      {entries.map(([k, val]) => {
        const nested = isObj(val) || (Array.isArray(val) && !asTable(val))
        return (
          <div key={k} className="flex gap-2 py-0.5">
            <span className="w-28 shrink-0 break-all font-mono text-muted-foreground">{k}</span>
            <span className="min-w-0 flex-1">
              {nested ? (
                <div className="border-l border-border/60 pl-2"><NbkValue v={val} depth={depth + 1} /></div>
              ) : (
                <NbkValue v={val} depth={depth + 1} />
              )}
            </span>
          </div>
        )
      })}
    </div>
  )
}

export function NbkNodeOutputView({ node, updateAttributes }: any) {
  const { ws, path, node_id: nodeId, title } = node.attrs as Record<string, string>
  const mode: string = node.attrs.mode || "live"
  const snapshot: OrchNodeOutput[] | null = node.attrs.snapshot || null
  const [outs, setOuts] = useState<OrchNodeOutput[] | null>(snapshot)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // newest run of the runbook that actually produced this node's outputs
  const load = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const { runs } = await api.orchRunsFor(ws, path, 20)
      for (const r of runs) {
        const res = await api.orchNodeOutputs(r.id, nodeId).catch(() => null)
        if (res?.outputs?.length) { setOuts(res.outputs); return }
      }
      setError("No run of this node yet — run it on the canvas.")
    } catch (e: any) {
      setError(e?.message || "Could not load the node output")
    } finally {
      setBusy(false)
    }
  }, [ws, path, nodeId])

  useEffect(() => {
    if (mode === "live") void load()
    else setOuts(snapshot)
  }, [mode, load]) // eslint-disable-line react-hooks/exhaustive-deps

  const viewer = outs ? viewerSpecOf(outs) : null
  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Play className="h-3 w-3 text-muted-foreground" />
        <span className="truncate">{title || nodeId}</span>
        <span className="truncate font-mono text-[10px] text-muted-foreground/70">{path.split("/").pop()}</span>
        {busy && <Loader2 className="h-3 w-3 animate-spin" />}
        {mode === "live" && (
          <Button variant="ghost" size="icon" className="h-5 w-5" title="Reload from the latest run" onClick={() => void load()}>
            <RefreshCw className="h-3 w-3" />
          </Button>
        )}
        {/* the lock only matters when the output renders a viewer —
         *  hidden for text/table outputs where it would do nothing */}
        {viewer && (
          <LockToggle
            locked={node.attrs.locked !== false}
            onChange={(v) => updateAttributes({ locked: v })}
          />
        )}
        <ModeToggle
          mode={mode}
          onChange={(m) => {
            if (m === "snapshot" && !outs) return
            updateAttributes({ mode: m, ...(m === "snapshot" ? { snapshot: outs } : {}) })
          }}
        />
      </div>
      {error && <div className={errCls}>{error}</div>}
      {viewer ? (
        <div className={`h-[420px] p-1${node.attrs.locked !== false ? " pointer-events-none" : ""}`}>
          <ViewerOutput outputs={outs ?? undefined} ws={ws} viewerId={`nbk:${ws}:${path}:${nodeId}`} />
        </div>
      ) : (
        outs?.map((o) => (
          <div key={o.artifact_id || o.port} className="border-t border-border first:border-t-0">
            <div className="px-2.5 pt-1.5 text-[10px] text-muted-foreground">{o.port} ({o.dtype})</div>
            <div className="max-h-60 select-text overflow-auto px-2.5 pb-2 text-[11px]"
              draggable={false}
              data-nodrag
              style={{ WebkitUserDrag: "none" } as CSSProperties}
              onMouseDownCapture={(e) => e.stopPropagation()}
              onCopyCapture={(e) => e.stopPropagation()}
              onCutCapture={(e) => e.stopPropagation()}>
              {o.mime?.startsWith("image/")
                ? <ImageOutputs outputs={[o]} />
                : o.preview
                ? <TableOutputs outputs={[o]} />
                : o.value === undefined
                ? <pre className="font-mono">{o.path ?? ""}</pre>
                : <NbkValue v={o.value} />}
            </div>
          </div>
        ))
      )}
    </NodeViewWrapper>
  )
}

/* ─── /query — SQL over workspace files ─── */

export function QueryBlockView({ node, updateAttributes }: any) {
  const sql: string = node.attrs.sql || ""
  const sources: string[] = node.attrs.sources || []
  const mode: string = node.attrs.mode || "live"
  const snapshot: QueryResult | null = node.attrs.snapshot || null
  const [result, setResult] = useState<QueryResult | null>(snapshot)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = useCallback(async () => {
    if (!sql.trim()) { setError("Write a SELECT query first"); return }
    setBusy(true); setError(null)
    try {
      const absSources = sources.map((s: string) => resolveSrc(s)).filter(Boolean)
      const r = await dbQuery(sql, absSources, 500)
      setResult(r)
      if (mode === "snapshot") updateAttributes({ snapshot: r })
    } catch (e: any) {
      setError(e?.message || "Query failed")
    } finally {
      setBusy(false)
    }
  }, [sql, sources, mode, updateAttributes])

  const setSource = (i: number, v: string) => {
    const next = [...sources]
    next[i] = v
    updateAttributes({ sources: next })
  }

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Database className="h-3 w-3 text-muted-foreground" />
        <span>SQL Query</span>
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : (
          <Button type="button" variant="outline" size="sm" className="h-6 gap-1 px-1.5 text-[10px]" onClick={run}><Play className="h-2.5 w-2.5" /> Run</Button>
        )}
        <ModeToggle mode={mode} onChange={(m) => {
          updateAttributes({ mode: m, ...(m === "snapshot" && result ? { snapshot: result } : {}) })
        }} />
      </div>

      <div className="space-y-1 px-2 py-1.5">
        {sources.map((s: string, i: number) => (
          <div key={i}>
            <div className="flex items-center gap-1">
              <span className="w-14 shrink-0 truncate font-mono text-[9px] text-muted-foreground" title={tableNameFor(s)}>{tableNameFor(s)}</span>
              <SrcInput value={s} placeholder="source file (csv/tsv/db)" onCommit={(v) => setSource(i, normalizeSrcInput(v))} />
              <Button type="button" variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => updateAttributes({ sources: sources.filter((_: string, j: number) => j !== i) })}>
                <X className="h-2.5 w-2.5" />
              </Button>
            </div>
            <DbSourceHint src={s} />
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" className="h-6 gap-1 px-1.5 text-[10px]" onClick={() => updateAttributes({ sources: [...sources, ""] })}>
          <Plus className="h-2.5 w-2.5" /> Add source file
        </Button>
        <Textarea
          className="min-h-[52px] resize-y px-2 py-1 font-mono text-[11px]"
          placeholder={'SELECT * FROM "hits" ORDER BY score DESC'}
          value={sql}
          onChange={(e) => updateAttributes({ sql: e.target.value })}
          onKeyDown={(e) => {
            e.stopPropagation()
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") run()
          }}
        />
      </div>

      {error && <div className={errCls}>{error}</div>}
      {(mode === "snapshot" ? snapshot : result) && <ResultTable result={(mode === "snapshot" ? snapshot : result)!} />}
    </NodeViewWrapper>
  )
}

/* ─── /import — CSV → database ─── */

export function DbImportView({ node, updateAttributes }: any) {
  const sources: { path: string; table?: string }[] = node.attrs.sources || []
  const dbPath: string = node.attrs.db_path || ""
  const summary = node.attrs.summary as { db_path: string; rel_path?: string; tables: { table: string; rows: number; columns: number }[] } | null
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = async () => {
    if (!dbPath.trim()) { setError("Set a database name first"); return }
    const srcs = sources.map((s) => ({ path: resolveSrc(s.path), table: s.table || tableNameFor(s.path) })).filter((s) => s.path)
    if (!srcs.length) { setError("Add at least one source file"); return }
    setBusy(true); setError(null)
    try {
      const res = await dbImport(resolveSrc(dbPath), srcs)
      updateAttributes({ summary: res, db_path: relativize(res.rel_path || res.db_path) })
    } catch (e: any) {
      setError(e?.message || "Import failed")
    } finally {
      setBusy(false)
    }
  }

  const setSource = (i: number, v: string) => {
    const next = [...sources]
    next[i] = { ...next[i], path: v }
    updateAttributes({ sources: next })
  }

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Database className="h-3 w-3 text-muted-foreground" />
        <span>CSV → Database</span>
        {busy ? <Loader2 className="h-3 w-3 animate-spin ml-1" /> : (
          <Button type="button" variant="outline" size="sm" className="h-6 gap-1 px-1.5 text-[10px]" onClick={run}><Play className="h-2.5 w-2.5" /> Import</Button>
        )}
      </div>
      <div className="space-y-1 px-2 py-1.5">
        <div className="flex items-center gap-1">
          <span className="w-14 shrink-0 text-[9px] text-muted-foreground">db name</span>
          <SrcInput value={dbPath} placeholder="assay.db" onCommit={(v) => updateAttributes({ db_path: normalizeSrcInput(v) })} />
        </div>
        {sources.map((s, i) => (
          <div key={i} className="flex items-center gap-1">
            <span className="w-14 shrink-0 truncate font-mono text-[9px] text-muted-foreground">{s.table || tableNameFor(s.path)}</span>
            <SrcInput value={s.path} placeholder="file.csv" onCommit={(v) => setSource(i, normalizeSrcInput(v))} />
            <Button type="button" variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => updateAttributes({ sources: sources.filter((_: any, j: number) => j !== i) })}>
              <X className="h-2.5 w-2.5" />
            </Button>
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" className="h-6 gap-1 px-1.5 text-[10px]" onClick={() => updateAttributes({ sources: [...sources, { path: "" }] })}>
          <Plus className="h-2.5 w-2.5" /> Add file
        </Button>
      </div>
      {error && <div className={errCls}>{error}</div>}
      {summary && (
        <div className="border-t border-border px-2 py-1.5 text-[10px]">
          <div className="text-muted-foreground mb-1">Created <span className="font-mono text-foreground">{summary.rel_path || summary.db_path}</span></div>
          {summary.tables.map((t) => (
            <div key={t.table} className="font-mono text-[9px] text-muted-foreground">
              {t.table}: {t.rows} rows × {t.columns} cols — query as <span className="text-foreground">"{t.table}"</span>
            </div>
          ))}
        </div>
      )}
    </NodeViewWrapper>
  )
}

/* ─── /data — editable datasheet with typed columns, row/col headers ─── */

function colLetter(i: number): string {
  let s = ""
  let n = i + 1
  while (n > 0) {
    n -= 1
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26)
  }
  return s
}

/* ─── datasheet formulas: =SUM(A1:A5), =A2*B3+10, =AVG(...), MIN/MAX/COUNT ─── */

function colIndex(letters: string): number {
  let n = 0
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

const cellNum = (rows: string[][], r: number, c: number): number => {
  const n = parseFloat(rows[r]?.[c] ?? "")
  return Number.isFinite(n) ? n : 0
}

export function evalFormula(raw: string, rows: string[][]): number | null {
  try {
    let e = raw.replace(/^=/, "").trim().toUpperCase()
    if (!e) return null
    // expand A1:B3 ranges into comma-separated cell values
    e = e.replace(/([A-Z]+\d+)\s*:\s*([A-Z]+\d+)/g, (_m, a, b) => {
      const ma = String(a).match(/^([A-Z]+)(\d+)$/), mb = String(b).match(/^([A-Z]+)(\d+)$/)
      if (!ma || !mb) return "0"
      const r1 = +ma[2] - 1, c1 = colIndex(ma[1]), r2 = +mb[2] - 1, c2 = colIndex(mb[1])
      const vals: number[] = []
      for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++)
        for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) vals.push(cellNum(rows, r, c))
      return vals.join(",") || "0"
    })
    // single cell refs → numbers
    e = e.replace(/[A-Z]+\d+/g, (ref) => {
      const m = ref.match(/^([A-Z]+)(\d+)$/)!
      return String(cellNum(rows, +m[2] - 1, colIndex(m[1])))
    })
    e = e.replace(/\^/g, "**")
    if (!/^[\d+\-*/().,\sA-Z]+$/.test(e)) return null
    const SUM = (...a: number[]) => a.reduce((s, x) => s + x, 0)
    const AVG = (...a: number[]) => (a.length ? SUM(...a) / a.length : 0)
    const env = { SUM, AVG, MEAN: AVG, MIN: Math.min, MAX: Math.max, COUNT: (...a: number[]) => a.length, ABS: Math.abs, SQRT: Math.sqrt, POW: Math.pow }
    const v = new Function(...Object.keys(env), `return (${e})`)(...Object.values(env))
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

export function DatasheetView({ node, updateAttributes }: any) {
  const rows: string[][] = node.attrs.rows || []
  const columns: { title: string; type: string }[] = node.attrs.columns || []
  const colCount = Math.max(columns.length, ...rows.map((r) => r.length), 1)
  const cols = Array.from({ length: colCount }, (_, i) => columns[i] || { title: "", type: "text" })

  const setRows = (next: string[][]) => updateAttributes({ rows: next })
  const setCols = (next: { title: string; type: string }[]) => updateAttributes({ columns: next })

  const padRow = (r: string[]) => Array.from({ length: colCount }, (_, ci) => r[ci] ?? "")
  const setCell = (r: number, c: number, v: string) => {
    const next = rows.map(padRow)
    if (!next[r]) next[r] = Array(colCount).fill("")
    next[r][c] = v
    setRows(next)
  }
  const addRow = () => setRows([...rows.map(padRow), Array(colCount).fill("")])
  const addCol = () => setCols([...cols, { title: "", type: "text" }])
  const delRow = (r: number) => setRows(rows.filter((_, ri) => ri !== r))
  const delCol = (c: number) => {
    setCols(cols.filter((_, ci) => ci !== c))
    setRows(rows.map((r) => r.filter((_, ci) => ci !== c)))
  }
  const setColTitle = (c: number, v: string) => {
    const next = [...cols]
    next[c] = { ...next[c], title: v }
    setCols(next)
  }
  const setColType = (c: number, t: string) => {
    const next = [...cols]
    next[c] = { ...next[c], type: t }
    setCols(next)
  }

  // Σ footer for numeric columns (shown when at least one holds a value)
  const sums = cols.map((col, ci) => {
    if (col.type !== "number") return null
    let any = false
    let sum = 0
    rows.forEach((r) => {
      const n = parseFloat(r[ci] ?? "")
      if (Number.isFinite(n)) {
        sum += n
        any = true
      }
    })
    return any ? sum : null
  })

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Table2 className="h-3.5 w-3.5 text-muted-foreground" />
        <span>Datasheet</span>
        <span className="text-[9px] font-normal text-muted-foreground/60">
          {rows.length} × {colCount}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button type="button" variant="outline" size="sm" className="h-6 gap-1 px-1.5 text-[10px]" onClick={addRow} title="Add row"><Plus className="h-3 w-3" /> Row</Button>
          <Button type="button" variant="outline" size="sm" className="h-6 gap-1 px-1.5 text-[10px]" onClick={addCol} title="Add column"><Plus className="h-3 w-3" /> Column</Button>
        </div>
      </div>
      <div className="max-h-80 overflow-auto">
        <table className="w-full border-collapse text-[11px]">
          <thead className="sticky top-0 z-10">
            <tr>
              <th className="w-9 border-b border-r border-border bg-muted px-1 py-1 text-[9px] font-normal text-muted-foreground">#</th>
              {cols.map((col, ci) => (
                <th key={ci} className="group border-b border-r border-border bg-muted p-0 font-normal">
                  <div className="flex items-center gap-0.5 px-1 py-0.5">
                    <input
                      className="h-6 min-w-0 flex-1 rounded-sm bg-transparent px-1 text-[10px] font-medium text-foreground outline-none placeholder:text-muted-foreground/50 focus:bg-background"
                      placeholder={colLetter(ci)}
                      value={col.title}
                      title="Column title"
                      onChange={(e) => setColTitle(ci, e.target.value)}
                      onKeyDown={(e) => e.stopPropagation()}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-5 shrink-0 px-1 font-mono text-[8px] text-muted-foreground"
                      title={`Type: ${col.type} — click to toggle text/number`}
                      onClick={() => setColType(ci, col.type === "number" ? "text" : "number")}
                    >
                      {col.type === "number" ? "123" : "abc"}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                      title="Delete column"
                      onClick={() => delCol(ci)}
                    >
                      <X className="h-2.5 w-2.5" />
                    </Button>
                  </div>
                </th>
              ))}
              <th className="w-8 border-b border-border bg-muted px-0.5 py-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-6 w-full text-muted-foreground"
                  title="Add column"
                  onClick={addCol}
                >
                  <Plus className="h-3 w-3" />
                </Button>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, ri) => (
              <tr key={ri} className="group/row">
                <td className="relative w-9 border-b border-r border-border bg-muted/30 text-center text-[9px] text-muted-foreground">
                  {ri + 1}
                  <button
                    type="button"
                    className="absolute inset-0 flex items-center justify-center text-destructive opacity-0 transition-opacity hover:bg-destructive/10 group-hover/row:opacity-100"
                    title="Delete row"
                    onClick={() => delRow(ri)}
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>                </td>
                {cols.map((col, ci) => {
                  const raw = row[ci] ?? ""
                  const isFormula = raw.startsWith("=")
                  const computed = isFormula ? evalFormula(raw, rows) : null
                  return (
                  <td key={ci} className="relative border-b border-r border-border/60 p-0">
                    <input
                      className={`h-6 w-full min-w-[72px] bg-transparent px-1.5 text-[11px] text-foreground outline-none focus:bg-primary/5 ${col.type === "number" || isFormula ? "text-right font-mono tabular-nums" : ""}`}
                      value={raw}
                      inputMode="text"
                      onChange={(e) => {
                        const v = e.target.value
                        if (col.type === "number" && v !== "" && !v.startsWith("=") && !/^-?\d*\.?\d*$/.test(v)) return
                        setCell(ri, ci, v)
                      }}
                      onKeyDown={(e) => e.stopPropagation()}
                    />
                    {isFormula && (
                      <span
                        className={`pointer-events-none absolute inset-y-0 right-1 flex items-center text-[10px] font-semibold ${computed === null ? "text-destructive" : "text-primary"}`}
                        title={raw}
                      >
                        {computed === null ? "#ERR" : `→${Number.isInteger(computed) ? computed : computed.toFixed(3)}`}
                      </span>
                    )}
                  </td>
                  )
                })}
                <td className="border-b border-border/60" />
              </tr>
            ))}
            <tr>
              <td colSpan={colCount + 2} className="p-0">
                <button
                  type="button"
                  className="flex h-7 w-full items-center justify-center gap-1 text-[10px] text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
                  onClick={addRow}
                >
                  <Plus className="h-3 w-3" /> Add row
                </button>
              </td>
            </tr>
          </tbody>
          {sums.some((s) => s !== null) && (
            <tfoot className="sticky bottom-0 bg-muted/60">
              <tr>
                <td className="border-r border-t border-border bg-muted px-1 text-center text-[9px] text-muted-foreground">Σ</td>
                {cols.map((_, ci) => (
                  <td key={ci} className="border-r border-t border-border px-1.5 py-1 text-right font-mono text-[10px] text-muted-foreground">
                    {sums[ci] !== null ? (Number.isInteger(sums[ci]) ? sums[ci] : (sums[ci] as number).toFixed(2)) : ""}
                  </td>
                ))}
                <td className="border-t border-border" />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </NodeViewWrapper>
  )
}
