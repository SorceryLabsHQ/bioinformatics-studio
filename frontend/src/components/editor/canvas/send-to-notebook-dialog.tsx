/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* "Copy to notebook" — right-click a node → pick a .nbk → the node's
 * output lands there. Snapshot freezes what the card shows now (viewer
 * specs become native structure / genome-browser blocks); Live inserts a
 * reference block that re-reads the node's latest run. Afterwards the
 * notebook opens so the copy is visible. */

import { useEffect, useRef, useState } from "react"
import { FilePlus, Loader2, NotebookPen } from "lucide-react"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import type { OrchNodeOutput } from "@/lib/api"
import { api } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"
import { surfaceState } from "@/lib/studio"
import {
  appendToNotebook,
  listNotebooks,
  fetchOutputImages,
  nodeOutputLiveBlock,
  nodeOutputsToBlocks,
  type LiveView,
} from "@/components/editor/notebook/sendToNotebook"

type Mode = "snapshot" | "live"

/* typed "name" / "name.nbk" / "dir/name.nbook" → the file to create —
 * a typed notebook extension is kept, bare names default to .nbook */
function notebookTarget(input: string): { stem: string; ext: string } {
  const t = input.trim()
  const m = t.match(/\.(nbk|nbook)$/i)
  return { stem: m ? t.slice(0, -m[0].length) : t, ext: m ? m[1].toLowerCase() : "nbook" }
}

export function SendToNotebookDialog({
  open,
  onOpenChange,
  ws,
  runbookPath,
  nodeId,
  title,
  outputs,
  logs,
  viewerId,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  ws?: string
  runbookPath?: string
  nodeId: string
  title: string
  outputs?: OrchNodeOutput[]
  logs?: string[]
  /** viewer surface suffix (`ngl:${tabId}:${nodeId}`) — live state rides
   *  into snapshot blocks so sites/camera survive the copy */
  viewerId?: string
}) {
  const [list, setList] = useState<{ name: string; path: string }[]>([])
  const [filter, setFilter] = useState("")
  const [mode, setMode] = useState<Mode>("snapshot")
  const [sending, setSending] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    if (!open || !ws) return
    setFilter("")
    void listNotebooks(ws).then(setList)
  }, [open, ws])

  const hasOutput = !!outputs?.length || !!logs?.length
  const send = async (nb: { name: string; path: string }) => {
    if (!ws || !runbookPath) return
    setSending(nb.path)
    try {
      // a snapshot copies what the viewer shows NOW — pull the live
      // surface state (sites/reprs/camera) when the node has one
      const live = (viewerId
        ? surfaceState(`ngl:${viewerId}`)
        : null) as LiveView | null
      const blocks =
        mode === "live"
          ? nodeOutputLiveBlock(ws, runbookPath, nodeId, title, outputs)
          : nodeOutputsToBlocks(title, outputs, logs, live, await fetchOutputImages(outputs))
      const landed = await appendToNotebook(ws, nb.path, blocks)
      onOpenChange(false)
      toast.success(`Copied ${mode === "live" ? "live output" : "output"} to ${nb.name}`)
      // show the notebook — opens the tab (or focuses it if already open)
      // another window already shows the notebook — don't open a second buffer here
      if (landed !== "other-window") void useWorkbench.getState().openFile(ws, nb.path)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to copy output")
    } finally {
      setSending(null)
    }
  }

  /* Type a name (or `dir/name`) → write an empty .nbk/.nbook in the
   * workspace root, then append this node's output to it — no
   * round-trip through the file explorer. A typed extension is kept;
   * bare names default to .nbk */
  const createAndSend = async () => {
    if (!ws || !runbookPath) return
    const { stem, ext } = notebookTarget(filter)
    if (!stem) return
    const path = `${stem}.${ext}`
    try {
      await api.writeFile(
        ws,
        path,
        JSON.stringify(
          {
            format: "sorcery-studio/notebook",
            version: 1,
            title: path.split("/").pop(),
            updated: new Date().toISOString(),
            doc: { type: "doc", content: [] },
          },
          null,
          2
        )
      )
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to create notebook")
      return
    }
    await send({ name: path.split("/").pop() || path, path })
  }

  /* ↓/↑ walk the rows (create row is index 0 when shown), Enter acts */
  const filtered = list.filter((n) =>
    n.name.toLowerCase().includes(filter.toLowerCase()))
  const canCreate = !!filter.trim()
  const rowCount = filtered.length + (canCreate ? 1 : 0)
  const activate = (i: number) => {
    if (canCreate && i === 0) void createAndSend()
    else {
      const n = filtered[i - (canCreate ? 1 : 0)]
      if (n) void send(n)
    }
  }
  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActive((a) => Math.min(a + 1, rowCount - 1))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActive((a) => Math.max(a - 1, 0))
    } else if (e.key === "Enter") {
      e.preventDefault()
      activate(active)
    }
  }
  useEffect(() => { setActive(0) }, [filter])
  useEffect(() => {
    rowRefs.current[active]?.scrollIntoView({ block: "nearest" })
  }, [active])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm" onClick={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle className="text-sm">Copy output to notebook</DialogTitle>
        </DialogHeader>
        <div className="flex rounded-md border border-border p-0.5 text-xs">
          {(["snapshot", "live"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={cn(
                "flex-1 rounded px-2 py-1 capitalize transition-colors",
                mode === m
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:text-foreground"
              )}
              onClick={() => setMode(m)}
              title={
                m === "snapshot"
                  ? "Freeze what the node shows now"
                  : "Keep it linked — re-reads the node's latest run"
              }
            >
              {m}
            </button>
          ))}
        </div>
        <p className="-mt-1 text-[11px] text-muted-foreground">
          {mode === "snapshot"
            ? hasOutput
              ? "A frozen copy of the current output."
              : "Nothing to copy yet — run the node first."
            : "Updates from the latest run; flip to snapshot in the notebook any time."}
        </p>
        <Input
          className="h-8 text-xs"
          placeholder="Filter or name a new notebook…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={onListKey}
        />
        <div className="max-h-64 overflow-y-auto rounded-md border border-border">
          {filter.trim() && (
            <button
              type="button"
              ref={(el) => { rowRefs.current[0] = el }}
              disabled={!!sending || (mode === "snapshot" && !hasOutput)}
              className={cn(
                "flex w-full items-center gap-2 border-b border-border px-2.5 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-50",
                active === 0 ? "bg-accent text-accent-foreground" : "text-primary"
              )}
              onClick={() => void createAndSend()}
            >
              <FilePlus className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                {`Create "${notebookTarget(filter).stem}.${notebookTarget(filter).ext}"`}
              </span>
            </button>
          )}
          {filtered.map((n, i) => {
            const idx = i + (canCreate ? 1 : 0)
            return (
              <button
                key={n.path}
                type="button"
                ref={(el) => { rowRefs.current[idx] = el }}
                disabled={!!sending || (mode === "snapshot" && !hasOutput)}
                className={cn(
                  "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-50",
                  active === idx && "bg-accent"
                )}
                onClick={() => void send(n)}
              >
                <NotebookPen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{n.name}</span>
                {sending === n.path && <Loader2 className="h-3 w-3 animate-spin" />}
              </button>
            )
          })}
          {!list.length && (
            <div className="px-3 py-4 text-xs text-muted-foreground">
              No .nbk/.nbook files — type a name above to create one.
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
