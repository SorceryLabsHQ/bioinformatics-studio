/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect } from "react"
import { Check, X } from "lucide-react"
import { api, type ReviewItem } from "@/lib/api"
import { editorKindFor } from "@/lib/editor-kind"
import { openDiff, useWorkbench } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"
import { useReview } from "@/stores/review"

/** Pending agent file-writes awaiting review — a bar between the
 *  transcript and the composer, shown only while the session has
 *  snapshots to resolve. Clicking a file opens a before/after diff
 *  tab in the main editor; ✓ keeps the write, ✗ restores the
 *  snapshot. */
export function ReviewBar({ sessionId }: { sessionId: string }) {
  const pending = useReview((s) => s.pending[sessionId])
  const init = useReview((s) => s.init)
  const refresh = useReview((s) => s.refresh)

  // load-on-open: the bar mounts per chat and catches up the pending
  // list once; agent.review bus events keep it live afterwards
  useEffect(() => {
    init()
    void refresh(sessionId)
  }, [sessionId, init, refresh])

  if (!pending?.length) return null

  const open = async (r: ReviewItem) => {
    /* knowledge-graph setting reviews open the graph itself, not a
     * JSON diff — the tab shows the live post-ingest state; reject
     * still restores the pre-ingest snapshot */
    if (r.kind === "setting" && r.key?.startsWith("agent.knowledge_graph")) {
      const gid = r.key.slice("agent.knowledge_graph".length).replace(/^\./, "") || "main"
      usePanes.getState().openTab("editor", {
        id: `graph:${gid}`,
        kind: "graph",
        title: r.path,
        graphId: gid,
      })
      return
    }
    try {
      const d = await api.agentReviewDiff(sessionId, r.id)
      /* setting-kind reviews (e.g. the knowledge graph) carry the raw
       * setting value — an object, not file text. Monaco models take
       * strings only; a bare object crashes the diff editor. */
      const text = (v: unknown) =>
        typeof v === "string" ? v : v == null ? "" : JSON.stringify(v, null, 2)
      openDiff(
        `review:${r.id}`,
        d.ws,
        d.path,
        text(d.before),
        text(d.after),
        "before agent",
        "current"
      )
      /* files with a native viewer (.runbook → canvas, .nbk → notebook,
       * media, sheets) also open the document itself — a JSON diff of a
       * versioned document is the audit trail, not the review surface.
       * Opened last so it lands focused, diff one tab over. */
      if (d.kind !== "setting" && editorKindFor(d.path) !== "code")
        void useWorkbench.getState().openFile(d.ws, d.path, { pinned: true })
    } catch {
      /* 404 = the review resolved since the last refresh */
      void refresh(sessionId)
    }
  }

  const act = (fn: (sid: string, rid: string) => Promise<void>, rid: string) =>
    void fn(sessionId, rid).catch(() => void refresh(sessionId))

  return (
    <div className="flex flex-wrap items-center gap-1 border-t border-border/60 px-2 py-1 text-micro">
      <span className="shrink-0 text-muted-foreground">
        {pending.length} changed file{pending.length === 1 ? "" : "s"}
      </span>
      {pending.map((r) => (
        <span
          key={r.id}
          className="flex items-center gap-0.5 rounded bg-muted/60 px-1 py-px"
        >
          <button
            title={r.path}
            onClick={() => void open(r)}
            className="max-w-32 truncate hover:text-foreground hover:underline"
          >
            {r.path.split("/").pop() ?? r.path}
          </button>
          <button
            aria-label={`accept ${r.path}`}
            title="Accept (keep the write)"
            onClick={() => act(useReview.getState().accept, r.id)}
            className="rounded-full p-px text-muted-foreground hover:text-emerald-500"
          >
            <Check className="h-2.5 w-2.5" />
          </button>
          <button
            aria-label={`reject ${r.path}`}
            title="Reject (restore the snapshot)"
            onClick={() => act(useReview.getState().reject, r.id)}
            className="rounded-full p-px text-muted-foreground hover:text-destructive"
          >
            <X className="h-2.5 w-2.5" />
          </button>
        </span>
      ))}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          onClick={() =>
            void useReview
              .getState()
              .acceptAll(sessionId)
              .catch(() => void refresh(sessionId))
          }
          className="rounded px-1 py-px text-muted-foreground hover:text-emerald-500"
        >
          Accept all
        </button>
        <button
          onClick={() =>
            void useReview
              .getState()
              .rejectAll(sessionId)
              .catch(() => void refresh(sessionId))
          }
          className="rounded px-1 py-px text-muted-foreground hover:text-destructive"
        >
          Reject all
        </button>
      </span>
    </div>
  )
}
