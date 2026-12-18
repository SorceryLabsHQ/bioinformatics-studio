/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Smart console line — stdout stays a plain log stream, but a line
 * that IS JSON gets the rich view: list-of-records / list-of-lists →
 * a table, any other JSON → pretty-printed, everything else → the
 * plain text it always was. */

import { useEffect, useMemo, useState } from "react"
import type { CSSProperties, ReactNode } from "react"
import { TextWrap } from "lucide-react"
import { apiBase, authToken, type OrchNodeOutput } from "@/lib/api"
import { cellJsonValue } from "../notebook/cell-json"

const MAX_ROWS = 50
const MAX_CELL = 120

type PlainObj = Record<string, unknown>

const isObj = (v: unknown): v is PlainObj =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** Value → { columns, rows } when it has a tabular shape:
 *  list-of-dicts (pandas records) or list-of-lists. */
export function asTable(v: unknown): { cols: string[]; rows: unknown[][] } | null {
  if (!Array.isArray(v) || v.length === 0) return null
  if (v.every((r) => isObj(r))) {
    const cols: string[] = []
    for (const r of v)
      for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k)
    if (cols.length === 0) return null
    return { cols, rows: v.map((r) => cols.map((c) => (r as PlainObj)[c])) }
  }
  if (v.every((r) => Array.isArray(r))) {
    const width = Math.max(...(v as unknown[][]).map((r) => r.length), 0)
    if (width === 0) return null
    return {
      cols: Array.from({ length: width }, (_, i) => String(i)),
      rows: (v as unknown[][]).map((r) =>
        Array.from({ length: width }, (_, i) => r[i])
      ),
    }
  }
  return null
}

/* A cell holding a complete JSON object/array gets a TextWrap toggle
 * in the corner — click swaps the compact text for the pretty-printed
 * JSON in place. Detection runs on the FULL raw string so truncated
 * cells still qualify; `children` is the compact display. */
export function CellJson({ raw, children }: { raw: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const json = useMemo(() => cellJsonValue(raw), [raw])
  if (json === null) return <>{children}</>
  return (
    <span>
      <button
        type="button"
        className="float-right ml-1 inline-flex h-4 w-4 items-center justify-center rounded border border-border/70 bg-card text-muted-foreground/70 hover:bg-muted hover:text-foreground"
        title={open ? "Back to compact text" : "Pretty-print JSON"}
        aria-label={open ? "Collapse JSON" : "Pretty-print JSON"}
        /* the card is a draggable atom — stopPropagation keeps PM out,
         * preventDefault stops the browser's HTML5 drag from starting
         * (a drag-start suppresses the click). Both must be in the
         * CAPTURE handler: once stopped, a bubble onMouseDown never
         * runs */
        onMouseDownCapture={(e) => { e.stopPropagation(); e.preventDefault() }}
        onClick={() => setOpen((o) => !o)}
      >
        <TextWrap className="h-2.5 w-2.5" />
      </button>
      {/* toggle swaps the cell text itself — compact ↔ pretty — rather
       *  than appending a second boxed view under it */}
      {open ? (
        <span className="whitespace-pre-wrap break-all font-mono">
          {JSON.stringify(json, null, 2)}
        </span>
      ) : (
        children
      )}
    </span>
  )
}

function Cell({ v }: { v: unknown }) {
  if (v === null || v === undefined)
    return <span className="text-muted-foreground/60">—</span>
  const s = typeof v === "object" ? JSON.stringify(v) : String(v)
  return (
    <CellJson raw={s}>
      {s.length > MAX_CELL ? s.slice(0, MAX_CELL) + "…" : s}
    </CellJson>
  )
}

export function DataTable({ cols, rows }: { cols: string[]; rows: unknown[][] }) {
  /* every column shows — the overflow container scrolls horizontally,
   * rows still cap at MAX_ROWS with a "+N more rows" note */
  const shownRows = rows.slice(0, MAX_ROWS)
  return (
    <div
      className="select-text overflow-auto"
      /* inside a notebook card (draggable atom node) the mousedown
       * capture keeps it from PM's drag-tracking and user-drag:none
       * stops the card's draggable attribute — a drag selects cell
       * text instead of dragging the block. Canvas no-ops. */
      draggable={false}
      data-nodrag
      style={{ WebkitUserDrag: "none" } as CSSProperties}
      onMouseDownCapture={(e) => e.stopPropagation()}
      onCopyCapture={(e) => e.stopPropagation()}
      onCutCapture={(e) => e.stopPropagation()}
    >
      <table
        data-slot="output-table"
        className="border-collapse text-left"
      >
        <thead>
          <tr>
            {cols.map((c) => (
              <th
                key={c}
                className="border border-border bg-muted px-1.5 py-0.5 font-medium text-foreground whitespace-nowrap"
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shownRows.map((r, i) => (
            <tr key={i}>
              {cols.map((_, j) => (
                <td
                  key={j}
                  className="border border-border/60 px-1.5 py-0.5 align-top text-foreground"
                >
                  <Cell v={r[j]} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > MAX_ROWS && (
        <div className="py-0.5 text-muted-foreground">
          … {rows.length - MAX_ROWS} more rows
        </div>
      )}
    </div>
  )
}

/** One console line. Plain text renders exactly as before; a line that
 *  parses as JSON gets pretty-printed — as a table when the shape is
 *  records/lists, as an indented block otherwise. */
export function LogLine({ line }: { line: string }) {
  const t = line.trim()
  let v: unknown
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      v = JSON.parse(t)
    } catch {
      /* not JSON — falls through to the plain-text line */
    }
  }
  const table = asTable(v)
  if (table) return <DataTable cols={table.cols} rows={table.rows} />
  if (isObj(v) || Array.isArray(v))
    return (
      <pre
        data-slot="output-json"
        className="whitespace-pre-wrap break-all text-foreground"
      >
        {JSON.stringify(v, null, 2)}
      </pre>
    )
  return (
    <div className="whitespace-pre-wrap break-all text-foreground">
      {line}
    </div>
  )
}

/** Router verdict card — the judge's recorded decision is committed as
 *  the `decision` output artifact ({verdict, strategy, notes}); rendered
 *  under the log tail so the router's ANSWER is visible at a glance,
 *  not just as [router] report lines. For llm runs the verdict also
 *  carries _model + _prompt (the exact contract sent) — the prompt
 *  stays a hover away on the model tag, the full record auditable via
 *  the artifact. */
export function RouterDecision({ value }: { value: unknown }) {
  const verdict = isObj(value) && isObj(value.verdict) ? value.verdict : null
  if (!verdict) return null
  const action = String(verdict.action ?? "route")
  const rerun = isObj(verdict.rerun) ? verdict.rerun : null
  const overrides =
    rerun && isObj(rerun.overrides) ? rerun.overrides : null
  const headline =
    action === "route"
      ? `route → ${String(verdict.route ?? "?")}`
      : action === "rerun"
        ? `rerun · from ${String(rerun?.from ?? "?")}`
        : "stop"
  const notes = String(verdict.notes ?? "")
  const reason = rerun ? String(rerun.reason ?? "") : ""
  const conf =
    typeof verdict.confidence === "number" ? verdict.confidence : null
  const model =
    typeof verdict._model === "string" && verdict._model
      ? verdict._model
      : null
  const prompt =
    typeof verdict._prompt === "string" ? verdict._prompt : undefined
  return (
    <div
      data-slot="router-decision"
      className="mt-1 border-t border-border/50 pt-1"
    >
      <div className="flex items-baseline gap-1.5">
        <span className="font-medium text-foreground">
          decision · {headline}
        </span>
        {conf !== null && (
          <span className="text-muted-foreground">
            conf {conf.toFixed(2)}
          </span>
        )}
        {model && (
          <span
            className="ml-auto text-muted-foreground/70"
            title={prompt ?? model}
          >
            {model}
          </span>
        )}
      </div>
      {overrides && Object.keys(overrides).length > 0 && (
        <div className="text-muted-foreground">
          {Object.entries(overrides)
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
            .join("  ")}
        </div>
      )}
      {reason && (
        <div className="whitespace-pre-wrap break-all text-muted-foreground">
          reason: {reason}
        </div>
      )}
      {notes && (
        <div className="whitespace-pre-wrap break-all text-muted-foreground">
          {notes}
        </div>
      )}
    </div>
  )
}

/** Image outputs (matplotlib figures) — the artifact bytes are fetched
 *  with the session header and shown from an object URL. */
export function ImageOutputs({ outputs }: { outputs?: OrchNodeOutput[] }) {
  const imgs = (outputs ?? []).filter((o) => o.mime?.startsWith("image/"))
  if (imgs.length === 0) return null
  return (
    <>
      {imgs.map((o) => (
        <ArtifactImage key={o.artifact_id} out={o} />
      ))}
    </>
  )
}

function ArtifactImage({ out }: { out: OrchNodeOutput }) {
  const [url, setUrl] = useState<string | null>(null)
  const [err, setErr] = useState(false)
  useEffect(() => {
    let live = true
    let obj: string | null = null
    setErr(false)
    const t = authToken.get()
    fetch(`${apiBase()}/api/orch/artifacts/${encodeURIComponent(out.artifact_id)}/raw`, {
      headers: t ? { Authorization: `Bearer ${t}` } : {},
    })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => {
        if (!live) return
        obj = URL.createObjectURL(b)
        setUrl(obj)
      })
      .catch(() => live && setErr(true))
    return () => {
      live = false
      if (obj) URL.revokeObjectURL(obj)
    }
  }, [out.artifact_id])
  if (err) return <span className="text-destructive">{out.port}: failed to load image</span>
  if (!url) return <span className="text-muted-foreground">loading {out.port}…</span>
  return (
    <img
      data-slot="output-image"
      src={url}
      alt={out.port}
      className="my-1 max-w-full rounded border border-border/60 bg-white"
    />
  )
}

/** DataFrame outputs — the committed head preview rendered as a table,
 *  with the full shape so a truncated view says so. */
export function TableOutputs({ outputs }: { outputs?: OrchNodeOutput[] }) {
  const tables = (outputs ?? []).filter((o) => o.preview)
  if (tables.length === 0) return null
  return (
    <>
      {tables.map((o) => {
        const { cols, rows, shape } = o.preview!
        return (
          <div key={o.artifact_id} data-slot="output-dataframe" className="my-1">
            <div className="text-muted-foreground">
              {o.port} · {shape[0]} rows × {shape[1]} cols
            </div>
            <DataTable cols={cols} rows={rows} />
            {(shape[0] > rows.length || shape[1] > cols.length) && (
              <div className="py-0.5 text-muted-foreground">
                showing first {rows.length} rows × {cols.length} cols
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}
