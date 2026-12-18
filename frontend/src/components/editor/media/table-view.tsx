/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useRef, useState, lazy, Suspense } from "react"
import { Braces, Table2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { api, apiBase, authToken } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"
import type { PaneTab } from "@/stores/panes"

// the "text" toggle is a real editor, not a readout — csv/tsv stay
// editable in monaco (lazy so the table doesn't drag in the 1.2MB chunk)
const CodeEditor = lazy(() =>
  import("@/components/editor/code/code-editor").then((m) => ({
    default: m.CodeEditor,
  }))
)

/* Sheet view for delimited text + spreadsheets. Three paths:
 *  - normal csv/tsv — parse the workbench buffer, editable via "text"
 *  - oversized csv/tsv (>32MB read cap) — ranged pages stream in, rows
 *    parse incrementally; read-only
 *  - xlsx/xls — /raw bytes → SheetJS (lazy — it's a heavy dep)
 * Rendering is windowed always: rows are fixed-height flex rows inside
 * a spacer, so a 500k-row file paints ~60 divs, not 500k <tr>s. */

const ROW_H = 24
const OVERSCAN = 16
const PAGE_BYTES = 4 * 1024 * 1024
const MAX_ROWS = 300_000
const WIDTH_SAMPLE = 400
const MAX_COL_CH = 60
// px-2 on a cell is 16px ≈ 2.7ch at the grid's mono size; widths are
// border-box, so budget it or the last chars truncate ("with…")
const CELL_PAD = 3

/** Split delimited text into rows — RFC-4180: quoted fields, ""
 * escapes, embedded newlines, \r\n. Trailing empty row dropped. */
export function parseDelimited(text: string, delim: string): string[][] {
  const s = new DelimitedStream(delim)
  const rows = s.feed(text)
  const tail = s.finish()
  if (tail) rows.push(tail)
  if (rows.length && rows[rows.length - 1].length === 1 &&
      rows[rows.length - 1][0] === "") {
    rows.pop()
  }
  return rows
}

/** Streaming RFC-4180 parser — feed() returns the rows each chunk
 * completes; a quoted field spanning a page boundary just holds. */
export class DelimitedStream {
  private row: string[] = []
  private field = ""
  private inQuotes = false
  private freshField = true // '"' opens a quote only at a field start
  private delim: string
  constructor(delim: string) {
    this.delim = delim
  }

  feed(text: string): string[][] {
    const out: string[][] = []
    const d = this.delim
    const n = text.length
    let i = 0
    while (i < n) {
      const c = text[i]
      if (this.inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            this.field += '"'
            i += 2
            continue
          }
          this.inQuotes = false
          // an empty field after a closed quote can still open a new
          // one — same rule as the whole-text parser (field === "")
          this.freshField = this.field === ""
          i++
          continue
        }
        this.field += c
        i++
        continue
      }
      if (c === '"' && this.freshField) {
        this.inQuotes = true
        this.freshField = false
        i++
        continue
      }
      if (text.startsWith(d, i)) {
        this.row.push(this.field)
        this.field = ""
        this.freshField = true
        i += d.length
        continue
      }
      if (c === "\r" || c === "\n") {
        if (c === "\r" && text[i + 1] === "\n") i++
        this.row.push(this.field)
        this.field = ""
        this.freshField = true
        out.push(this.row)
        this.row = []
        i++
        continue
      }
      this.field += c
      this.freshField = false
      i++
    }
    return out
  }

  /** The unterminated tail row at EOF, if any. */
  finish(): string[] | null {
    if (this.field === "" && this.row.length === 0) return null
    this.row.push(this.field)
    const r = this.row
    this.row = []
    this.field = ""
    this.freshField = true
    return r
  }
}

/** Delimiter from extension, sniffed as a fallback (a .csv that is
 * actually tab-separated still parses sanely). */
export function delimiterFor(path: string, text: string): { ch: string; name: string } {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  if (ext === "tsv" || ext === "tab") return { ch: "\t", name: "tab" }
  if (ext === "csv") return { ch: ",", name: "comma" }
  const head = text.slice(0, 4096)
  const tabs = (head.match(/\t/g) ?? []).length
  const commas = (head.match(/,/g) ?? []).length
  return tabs > commas ? { ch: "\t", name: "tab" } : { ch: ",", name: "comma" }
}

function isNumeric(v: string): boolean {
  return v !== "" && !isNaN(Number(v))
}

function fmtBytes(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`
  return `${n} B`
}

/** Column widths in ch units — the grid is monospace, so characters
 * are a real width; sampled from the first rows, capped. */
function colWidths(header: string[], body: string[][]): number[] {
  const cols = Math.max(
    header.length,
    body.slice(0, WIDTH_SAMPLE).reduce((m, r) => Math.max(m, r.length), 0)
  )
  const w = new Array<number>(cols).fill(6)
  for (let i = 0; i < header.length; i++)
    w[i] = Math.min(MAX_COL_CH, Math.max(w[i], (header[i] ?? "").length + CELL_PAD))
  for (const r of body.slice(0, WIDTH_SAMPLE))
    for (let i = 0; i < r.length; i++)
      if (r[i].length + CELL_PAD > w[i])
        w[i] = Math.min(MAX_COL_CH, r[i].length + CELL_PAD)
  return w
}

/** A column is numeric when every sampled non-empty cell parses as a
 * number — header + cells then right-align together. */
function numericCols(cols: number, body: string[][]): boolean[] {
  const num = new Array<boolean>(cols).fill(true)
  const seen = new Array<boolean>(cols).fill(false)
  for (const r of body.slice(0, WIDTH_SAMPLE))
    for (let i = 0; i < cols; i++) {
      const v = r[i] ?? ""
      if (v === "") continue
      seen[i] = true
      if (!isNumeric(v)) num[i] = false
    }
  return num.map((n, i) => n && seen[i])
}

/** The windowed grid — fixed row height, only the visible slice is in
 * the DOM; columns are fixed ch widths so rows align without <table>'s
 * whole-content auto layout. */
function Sheet({
  header,
  body,
  note,
}: {
  header: string[]
  body: string[][]
  note?: string
}) {
  const scRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(0)

  useEffect(() => {
    const el = scRef.current
    if (!el) return
    setViewH(el.clientHeight)
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => setViewH(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const widths = useMemo(() => colWidths(header, body), [header, body])
  const cols = widths.length
  const numCol = useMemo(() => numericCols(cols, body), [cols, body])
  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN)
  const last = Math.min(
    body.length,
    Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN
  )

  const cell = (v: string | undefined, i: number, headerCell = false) => (
    <span
      key={i}
      title={!headerCell && (v ?? "").length > 60 ? v : undefined}
      style={{ width: `${widths[i]}ch`, minWidth: `${widths[i]}ch` }}
      className={cn(
        "box-border shrink-0 truncate whitespace-nowrap border-r border-border/30 px-2",
        numCol[i] && "text-right",
        headerCell
          ? "py-1 font-medium text-foreground"
          : isNumeric(v ?? "")
            ? "text-foreground/90"
            : "text-foreground/80"
      )}
    >
      {v ?? (headerCell ? `col_${i + 1}` : "")}
    </span>
  )

  return (
    <div
      ref={scRef}
      className="min-h-0 flex-1 overflow-auto font-mono text-micro"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ minWidth: `${widths.reduce((a, b) => a + b, 0) + 8}ch` }}>
        <div className="sticky top-0 z-10 flex border-b border-border/40 bg-muted">
          <span className="w-12 shrink-0 border-r border-border/40 px-2 py-1 text-right text-muted-foreground/60">
            #
          </span>
          {Array.from({ length: cols }, (_, i) => cell(header[i], i, true))}
        </div>
        <div className="relative" style={{ height: body.length * ROW_H }}>
          {body.slice(first, last).map((r, k) => {
            const ri = first + k
            return (
              <div
                key={ri}
                className={cn(
                  "absolute flex font-mono text-micro leading-6",
                  ri % 2 === 1 && "bg-muted/20"
                )}
                style={{ top: ri * ROW_H, height: ROW_H }}
              >
                <span className="w-12 shrink-0 select-none border-r border-border/30 px-2 text-right text-muted-foreground/50">
                  {ri + 1}
                </span>
                {Array.from({ length: cols }, (_, ci) => cell(r[ci], ci))}
              </div>
            )
          })}
        </div>
      </div>
      {note && (
        <div className="sticky bottom-0 border-t border-border/40 bg-muted/80 px-3 py-1.5 text-micro text-muted-foreground backdrop-blur">
          {note}
        </div>
      )}
    </div>
  )
}

/** xlsx/xls — whole file through /raw (zip container needs the full
 * archive), SheetJS lazily so text files never pay its weight. */
function XlsxTable({ tab }: { tab: PaneTab }) {
  const [sheets, setSheets] = useState<{ name: string; rows: string[][] }[]>([])
  const [sel, setSel] = useState(0)
  const [err, setErr] = useState("")
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let dead = false
    ;(async () => {
      try {
        const url =
          `${apiBase()}/api/files/${encodeURIComponent(tab.ws ?? "")}` +
          `/raw?path=${encodeURIComponent(tab.path ?? "")}`
        const token = authToken.get()
        const res = await fetch(url, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        })
        if (!res.ok) throw new Error(`read failed (${res.status})`)
        const ab = await res.arrayBuffer()
        const xlsx = await import("xlsx")
        const wb = xlsx.read(ab, { type: "array" })
        if (dead) return
        setSheets(
          wb.SheetNames.map((name) => ({
            name,
            rows: (xlsx.utils.sheet_to_json(wb.Sheets[name], {
              header: 1,
              defval: "",
              raw: false,
              blankrows: false,
            }) as unknown[][])
              .slice(0, MAX_ROWS)
              .map((r) => r.map((v) => (v == null ? "" : String(v)))),
          }))
        )
      } catch (e) {
        if (!dead) setErr(e instanceof Error ? e.message : String(e))
      } finally {
        if (!dead) setLoading(false)
      }
    })()
    return () => {
      dead = true
    }
  }, [tab.ws, tab.path])

  if (loading)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Reading workbook…
      </div>
    )
  if (err)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        {err}
      </div>
    )
  const sheet = sheets[sel] ?? sheets[0]
  const rows = sheet?.rows ?? []
  const header = rows[0] ?? []
  const body = rows.slice(1)

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border/40 px-2 py-1">
        <Table2 className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-mono text-micro text-muted-foreground">
          {body.length.toLocaleString()} rows × {header.length} cols
        </span>
        {sheets.length > 1 && (
          <select
            aria-label="sheet"
            className="rounded bg-transparent px-1 py-0.5 font-mono text-micro text-foreground outline-none"
            value={sel}
            onChange={(e) => setSel(Number(e.target.value))}
          >
            {sheets.map((s, i) => (
              <option key={s.name} value={i}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        <span className="ml-auto font-mono text-micro text-muted-foreground/60">
          read-only
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="flex h-full items-center justify-center text-micro text-muted-foreground">
          empty sheet
        </div>
      ) : (
        <Sheet
          header={header}
          body={body}
          note={
            (sheet?.rows.length ?? 0) >= MAX_ROWS
              ? `stopped at ${MAX_ROWS.toLocaleString()} rows — workbook is larger`
              : undefined
          }
        />
      )}
    </div>
  )
}

export function TableView({ tab }: { tab: PaneTab }) {
  const ext = (tab.path ?? tab.title).split(".").pop()?.toLowerCase() ?? ""
  if (ext === "xlsx" || ext === "xls") return <XlsxTable tab={tab} />
  return <DelimitedTable tab={tab} />
}

function DelimitedTable({ tab }: { tab: PaneTab }) {
  const buf = useWorkbench((s) => s.buffers[tab.id])
  const [raw, setRaw] = useState(false)
  const oversized = !!buf?.oversized

  // -- paged state (oversized files) --------------------------------------
  const [paged, setPaged] = useState<{
    rows: string[][]
    bytes: number
    size: number
    eof: boolean
    capped: boolean
    err: string
  }>({ rows: [], bytes: 0, size: 0, eof: false, capped: false, err: "" })

  useEffect(() => {
    if (!oversized || !tab.ws || !tab.path) return
    let dead = false
    const streamer = new DelimitedStream(
      delimiterFor(tab.path, "").ch
    )
    ;(async () => {
      let off = 0
      let acc: string[][] = []
      try {
        while (!dead) {
          const page = await api.readFile(tab.ws!, tab.path!, {
            offset: off,
            limit: PAGE_BYTES,
          })
          if (dead) return
          acc = acc.concat(streamer.feed(page.content))
          off = page.next_offset ?? off
          const capped = acc.length >= MAX_ROWS
          setPaged((p) => ({
            ...p,
            rows: capped ? acc.slice(0, MAX_ROWS) : acc,
            bytes: off,
            size: page.size,
            eof: !!page.eof || capped,
            capped,
          }))
          if (page.eof || capped || off <= (page.offset ?? 0)) break
        }
        const tail = streamer.finish()
        if (tail && tail.length + acc.length <= MAX_ROWS) {
          acc = acc.concat([tail])
          if (!dead) setPaged((p) => ({ ...p, rows: acc }))
        }
      } catch (e) {
        if (!dead)
          setPaged((p) => ({
            ...p,
            err: e instanceof Error ? e.message : String(e),
            eof: true,
          }))
      }
    })()
    return () => {
      dead = true
    }
    // buf identity, not just `oversized`: revert/reconcile re-marks the
    // buffer to restart the stream against changed bytes
  }, [oversized, buf, tab.ws, tab.path])

  // -- buffered path (normal files) ----------------------------------------
  const EMPTY = useMemo(
    () => ({ rows: [] as string[][], delim: { ch: ",", name: "comma" } }),
    []
  )
  const { rows, delim } = useMemo(() => {
    // raw mode edits stream through buf.content — reparsing a big csv
    // per keystroke is pure jank; the sheet isn't mounted then anyway
    if (oversized || raw) return EMPTY
    const text = buf?.content ?? ""
    const d = delimiterFor(tab.path ?? tab.title, text)
    return { rows: parseDelimited(text, d.ch), delim: d }
  }, [oversized, raw, buf?.content, tab.path, tab.title, EMPTY])

  if (!buf)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Loading…
      </div>
    )
  if (buf.encoding === "base64" && !oversized)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        {tab.title} isn't utf-8 text — nothing to tabulate
      </div>
    )

  const allRows = oversized ? paged.rows : rows
  const header = allRows[0] ?? []
  const body = allRows.slice(1)
  const delimName = oversized
    ? delimiterFor(tab.path ?? tab.title, "").name
    : delim.name
  const capped = oversized && paged.capped

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border/40 px-2 py-1">
        <Table2 className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-mono text-micro text-muted-foreground">
          {body.length.toLocaleString()}
          {oversized && !paged.eof ? "+" : ""} rows · {delimName}-separated
          {oversized && (
            <>
              {" · "}
              {fmtBytes(paged.bytes)}
              {paged.size ? ` of ${fmtBytes(paged.size)}` : ""}
            </>
          )}
        </span>
        {oversized ? (
          <span className="ml-auto font-mono text-micro text-muted-foreground/60">
            read-only · streamed
          </span>
        ) : (
          <button
            type="button"
            aria-label="toggle raw text"
            title={raw ? "show table" : "show raw text"}
            className={cn(
              "ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-micro",
              raw
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
            onClick={() => setRaw((v) => !v)}
          >
            {raw ? <Table2 className="h-3 w-3" /> : <Braces className="h-3 w-3" />}
            {raw ? "table" : "text"}
          </button>
        )}
      </div>

      {oversized && paged.err && allRows.length === 0 ? (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          {paged.err}
        </div>
      ) : raw && !oversized ? (
        <div className="min-h-0 flex-1">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Loading editor…
              </div>
            }
          >
            <CodeEditor tab={tab} kind="table" />
          </Suspense>
        </div>
      ) : allRows.length === 0 ? (
        <div className="flex h-full items-center justify-center text-micro text-muted-foreground">
          {oversized && !paged.eof ? "streaming rows…" : "empty file"}
        </div>
      ) : (
        <Sheet
          header={header}
          body={body}
          note={
            paged.err && oversized
              ? `stream failed: ${paged.err}`
              : capped
                ? `stopped at ${MAX_ROWS.toLocaleString()} rows — file is larger`
                : oversized && !paged.eof
                  ? "streaming…"
                  : undefined
          }
        />
      )}
    </div>
  )
}
