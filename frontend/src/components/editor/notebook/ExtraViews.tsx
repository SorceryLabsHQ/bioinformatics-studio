/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { NodeViewWrapper } from "@tiptap/react"
import { Beaker, Dna, Pause, Play, RotateCcw, Timer, Boxes } from "lucide-react"
import { downloadFile, resolveSrc, normalizeSrcInput } from "./api"
import { BlockGrip } from "./NodeViews"
import { BUFFER_RECIPES, weighOut } from "@/lib/buffers"
import { fmt, num, primerTm } from "@/lib/calc"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table"

const cardCls =
  "my-3 select-none overflow-hidden rounded-lg border border-border bg-card shadow-sm"
const headerCls =
  "flex h-8 items-center gap-2 border-b border-border bg-muted/50 px-2.5 text-[11px] font-medium text-muted-foreground"
const inputCls = "h-7 min-w-0 flex-1 px-2 font-mono text-[11px]"
const errCls =
  "border-t border-border bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"

function SrcInput({ value, placeholder, onCommit }: { value: string; placeholder: string; onCommit: (v: string) => void }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <Input
      className={inputCls}
      placeholder={placeholder}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") onCommit(v) }}
      onBlur={() => v !== value && onCommit(v)}
    />
  )
}

/* ─── /buffer — recipe → weigh-out table ─── */

export function BufferView({ node, updateAttributes }: any) {
  const recipeId: string = node.attrs.recipe || "pbs1x"
  const volMl = num(node.attrs.volMl) ?? 500
  const recipe = BUFFER_RECIPES.find((r) => r.id === recipeId) || BUFFER_RECIPES[0]
  const rows = useMemo(() => weighOut(recipe, volMl), [recipe, volMl])

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Beaker className="h-3 w-3 text-muted-foreground" />
        <Select value={recipeId} onValueChange={(v) => updateAttributes({ recipe: v })}>
          <SelectTrigger className="h-6 w-auto gap-1 border-transparent bg-transparent px-1 text-[11px] font-medium shadow-none hover:border-border">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {BUFFER_RECIPES.map((r) => <SelectItem key={r.id} value={r.id} className="text-xs">{r.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <span className="ml-auto flex items-center gap-1 text-[10px]">
          make
          <Input className="h-6 w-16 px-1 text-right font-mono text-[10px]"
            inputMode="decimal" value={node.attrs.volMl ?? ""}
            onChange={(e) => updateAttributes({ volMl: e.target.value })}
            onKeyDown={(e) => e.stopPropagation()} />
          mL
        </span>
      </div>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="h-7 px-2.5 text-[9px] uppercase tracking-wide">Component</TableHead>
            <TableHead className="h-7 px-2.5 text-right text-[9px] uppercase tracking-wide">Weigh / pipette</TableHead>
            <TableHead className="h-7 px-2.5 text-[9px] uppercase tracking-wide">Note</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r, i) => (
            <TableRow key={i}>
              <TableCell className="px-2.5 py-0.5 text-[11px]">{r.name}</TableCell>
              <TableCell className="px-2.5 py-0.5 text-right font-mono text-[11px] font-semibold text-primary">
                {r.amount < 10 ? fmt(r.amount, 3) : fmt(r.amount, 4)} {r.unit}
              </TableCell>
              <TableCell className="px-2.5 py-0.5 text-[10px] text-muted-foreground">{r.note || ""}</TableCell>
            </TableRow>
          ))}
          <TableRow className="hover:bg-transparent">
            <TableCell className="px-2.5 py-0.5 text-[11px] text-muted-foreground">Water to</TableCell>
            <TableCell className="px-2.5 py-0.5 text-right font-mono text-[11px] font-semibold">{fmt(volMl)} mL</TableCell>
            <TableCell />
          </TableRow>
        </TableBody>
      </Table>
      {recipe.note && <div className="border-t border-border bg-muted/30 px-2.5 py-1 text-[9px] text-muted-foreground">{recipe.note}</div>}
    </NodeViewWrapper>
  )
}

/* ─── /timer — countdown with persistence-safe attrs ─── */

function beep() {
  try {
    const ctx = new AudioContext();
    [0, 0.25, 0.5].forEach((t) => {
      const o = ctx.createOscillator()
      const g = ctx.createGain()
      o.connect(g); g.connect(ctx.destination)
      o.frequency.value = 880
      g.gain.setValueAtTime(0.08, ctx.currentTime + t)
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.2)
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.22)
    })
  } catch {}
}

export function TimerView({ node, updateAttributes }: any) {
  const totalSec = num(node.attrs.totalSec) ?? 600
  const remaining = num(node.attrs.remaining) ?? totalSec
  const startedAt = num(node.attrs.startedAt) ?? 0
  const [, tick] = useState(0)

  useEffect(() => {
    if (!startedAt) return
    const id = setInterval(() => tick((t) => t + 1), 500)
    return () => clearInterval(id)
  }, [startedAt])

  const elapsed = startedAt ? (Date.now() - startedAt) / 1000 : 0
  const left = Math.max(remaining - elapsed, 0)
  const done = startedAt !== 0 && left <= 0
  const firedRef = useRef(false)
  useEffect(() => {
    if (done && !firedRef.current) { firedRef.current = true; beep() }
    if (!done) firedRef.current = false
  }, [done])

  const mm = Math.floor(left / 60)
  const ss = Math.floor(left % 60)
  const hh = Math.floor(mm / 60)
  const disp = left >= 3600
    ? `${hh}:${String(mm % 60).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
    : `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
  const frac = totalSec > 0 ? left / totalSec : 0

  const start = () => updateAttributes({ startedAt: Date.now() })
  const pause = () => updateAttributes({ remaining: Math.max(Math.round(left), 0), startedAt: 0 })
  const reset = () => updateAttributes({ remaining: totalSec, startedAt: 0 })
  const setMin = (m: number) => updateAttributes({ totalSec: m * 60, remaining: m * 60, startedAt: 0 })
  const setSec = (s: number) => updateAttributes({ totalSec: s, remaining: s, startedAt: 0 })

  const [custom, setCustom] = useState("")
  const applyCustom = () => {
    const t = custom.trim().toLowerCase()
    if (!t) return
    let sec: number | null = null
    const parts = t.split(":")
    if (parts.length > 1 && parts.every((p) => /^\d+(\.\d+)?$/.test(p))) {
      sec = parts.length === 3 ? +parts[0] * 3600 + +parts[1] * 60 + +parts[2] : +parts[0] * 60 + +parts[1]
    } else {
      const m = t.match(/^(\d+(?:\.\d+)?)(h|m|s)$/)
      if (m) sec = +m[1] * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1)
      else if (/^\d+(\.\d+)?$/.test(t)) sec = +t * 60 // plain number = minutes
    }
    if (sec && sec > 0) { setSec(Math.round(sec)); setCustom("") }
  }

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Timer className="h-3 w-3 text-muted-foreground" />
        <Input className="h-6 min-w-0 flex-1 border-transparent bg-transparent px-1 text-[11px] shadow-none hover:border-border focus-visible:border-border"
          placeholder="Timer label (e.g. ligation incubation)" value={node.attrs.label || ""}
          onChange={(e) => updateAttributes({ label: e.target.value })} onKeyDown={(e) => e.stopPropagation()} />
        <span className="flex gap-0.5">
          {[5, 15, 30, 60].map((m) => (
            <Button key={m} type="button" variant="outline" size="sm" className="h-6 px-1.5 text-[10px]" onClick={() => setMin(m)}>{m}m</Button>
          ))}
          <Input
            className="h-6 w-[64px] border-transparent bg-transparent px-1 text-[11px] tabular-nums shadow-none hover:border-border focus-visible:border-border"
            placeholder="mm:ss"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") applyCustom() }}
            onBlur={applyCustom}
            title="Custom duration: mm:ss, hh:mm:ss, or 90s / 10m / 2h"
          />
        </span>
      </div>
      <div className="flex items-center gap-3 px-3 py-2.5">
        <div className={`font-mono text-2xl font-bold tabular-nums ${done ? "animate-pulse text-destructive" : "text-foreground"}`}>
          {done ? "DONE" : disp}
        </div>
        <div className="min-w-0 flex-1">
          <Progress value={frac * 100} className={`h-1.5 ${done ? "[&>div]:bg-destructive" : ""}`} />
          <div className="mt-0.5 text-[9px] text-muted-foreground">{fmt(totalSec / 60, 3)} min total</div>
        </div>
        <div className="flex gap-1">
          {startedAt ? (
            <Button type="button" variant="outline" size="icon" className="h-6 w-6" onClick={pause}><Pause className="h-3 w-3" /></Button>
          ) : (
            <Button type="button" variant="outline" size="icon" className="h-6 w-6" onClick={start}><Play className="h-3 w-3" /></Button>
          )}
          <Button type="button" variant="outline" size="icon" className="h-6 w-6" onClick={reset}><RotateCcw className="h-3 w-3" /></Button>
        </div>
      </div>
    </NodeViewWrapper>
  )
}

/* ─── /sequence — FASTA viewer with stats ─── */

const RES_COLORS: Record<string, string> = {
  A: "text-emerald-500", T: "text-red-400", U: "text-rose-400",
  G: "text-amber-500", C: "text-sky-500",
}

function parseFasta(text: string): { name: string; seq: string }[] {
  const recs: { name: string; seq: string }[] = []
  let cur: { name: string; seq: string } | null = null
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith(">")) {
      cur = { name: line.slice(1).trim() || "record", seq: "" }
      recs.push(cur)
    } else if (cur) {
      cur.seq += line.replace(/\s/g, "").toUpperCase()
    }
  }
  return recs.filter((r) => r.seq)
}

export function SequenceView({ node, updateAttributes }: any) {
  const src: string = node.attrs.src || ""
  const [recs, setRecs] = useState<{ name: string; seq: string }[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const recIdx = Math.min(num(node.attrs.rec) ?? 0, (recs?.length || 1) - 1)

  useEffect(() => {
    if (!src) { setRecs(null); return }
    let cancelled = false;
    (async () => {
      try {
        const blob = await downloadFile(resolveSrc(src))
        const text = await blob.text()
        if (!cancelled) setRecs(parseFasta(text))
        setError(null)
      } catch (e: any) {
        if (!cancelled) setError(e?.message || "File not found")
      }
    })()
    return () => { cancelled = true }
  }, [src])

  const rec = recs?.[recIdx]
  const stats = useMemo(() => {
    if (!rec) return null
    const s = rec.seq
    const gc = ((s.match(/[GC]/g) || []).length / s.length) * 100
    const tm = s.length <= 60 ? primerTm(s, 50) : null
    return { len: s.length, gc, tm }
  }, [rec])

  const lines = useMemo(() => {
    if (!rec) return []
    const out: { start: number; chunk: string }[] = []
    for (let i = 0; i < rec.seq.length; i += 60) out.push({ start: i + 1, chunk: rec.seq.slice(i, i + 60) })
    return out
  }, [rec])

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Dna className="h-3 w-3 text-muted-foreground" />
        <SrcInput value={src} placeholder="path/to/sequence.fasta" onCommit={(v) => updateAttributes({ src: normalizeSrcInput(v) })} />
        {recs && recs.length > 1 && (
          <Select value={String(recIdx)} onValueChange={(v) => updateAttributes({ rec: Number(v) })}>
            <SelectTrigger className="h-6 w-auto gap-1 px-1.5 text-[11px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              {recs.map((r, i) => <SelectItem key={i} value={String(i)} className="text-xs">{r.name.slice(0, 24)}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
      </div>
      {error && <div className={errCls}>{error}</div>}
      {rec && stats && (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-0.5 border-b border-border/60 px-2.5 py-1 text-[10px] text-muted-foreground">
            <span className="font-medium text-foreground">{rec.name}</span>
            <span>{stats.len} nt</span>
            <span>GC {fmt(stats.gc, 3)}%</span>
            {stats.tm && <span>Tm ≈ {fmt(stats.tm.recommended, 3)} °C</span>}
          </div>
          <div className="max-h-64 select-text overflow-auto px-2.5 py-1.5 font-mono text-[10.5px] leading-5"
            draggable={false}
            data-nodrag
            style={{ WebkitUserDrag: "none" } as CSSProperties}
            onMouseDownCapture={(e) => e.stopPropagation()}
            onCopyCapture={(e) => e.stopPropagation()}
            onCutCapture={(e) => e.stopPropagation()}>
            {lines.map((l) => (
              <div key={l.start} className="flex gap-3">
                <span className="w-10 shrink-0 select-none text-right text-muted-foreground/50">{l.start}</span>
                <span className="break-all tracking-wide">
                  {l.chunk.split("").map((ch, i) => (
                    <span key={i} className={RES_COLORS[ch] || "text-muted-foreground"}>{ch}</span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
      {!src && !error && <div className="px-2.5 py-2 text-[11px] text-muted-foreground">Enter a FASTA path relative to this notebook.</div>}
    </NodeViewWrapper>
  )
}

/* ─── entity chip — inline registry link ─── */

export function EntityChipView({ node }: any) {
  const src: string = node.attrs.src || ""
  const [entity, setEntity] = useState<{ name?: string; type?: string; [k: string]: any } | null>(null)

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const blob = await downloadFile(resolveSrc(src))
        setEntity(JSON.parse(await blob.text()))
      } catch {
        if (!cancelled) setEntity(null)
      }
    })()
    return () => { cancelled = true }
  }, [src])

  const fileName = src.split("/").pop() || src
  const name = entity?.name || entity?.id || fileName.replace(/\.(entity\.)?json$/i, "")
  const tooltip = entity
    ? Object.entries(entity).slice(0, 8).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("\n")
    : fileName

  return (
    <NodeViewWrapper
      as="span"
      className="mx-0.5 inline-flex cursor-default items-center gap-1 rounded-full border border-violet-500/40 bg-violet-500/10 px-2 py-px align-baseline text-[11px] font-medium text-violet-600 dark:text-violet-300"
      title={tooltip}
    >
      <Boxes className="h-3 w-3" />
      {name}
    </NodeViewWrapper>
  )
}
