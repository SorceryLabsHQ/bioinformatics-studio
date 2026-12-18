/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { ListOrdered, X } from "lucide-react"
import { api, type AgentMessage } from "@/lib/api"
import { useAgent } from "@/stores/agent"

/* a user row that is only the <attachments> block still has chips in
 * the transcript — here it just reads as its text */
const ATTACH_BLOCK_RE = /\s*<attachments>[\s\S]*<\/attachments>\s*$/

/** Messages sent while a turn is running. The backend holds each one
 *  until the running turn finishes, in send order — this lists them
 *  above the composer (instead of inline in the transcript) so ten
 *  queued messages read as a queue, each cancellable until the model
 *  reads it. A row waits in the PANEL, not the transcript, from send
 *  until a turn picks it up (meta.started_at) — meta-driven so the
 *  queue outlives turn_end: the next message keeps waiting for its
 *  OWN turn even after the running one completes. Renders nothing
 *  when the queue is empty. */
export function QueuePanel({
  sessionId,
  messages,
}: {
  sessionId: string
  messages: AgentMessage[]
}) {
  const live = useAgent((s) => s.turns[sessionId]?.queued) ?? []
  const steered = useAgent((s) => s.turns[sessionId]?.steered) ?? []
  /* waiting = sent mid-turn and not yet read; the live mirrors are
   * the fallback for rows persisted before meta.queued existed — but
   * a stamped row is never waiting, even if a stale mirror still
   * holds its id (syncQueue responses race the read). steered covers
   * the turn_end gap — queued clears on settle while a still-waiting
   * row stays until its own turn picks it up */
  const waitingIds = new Set(
    messages
      .filter(
        (m) => m.role === "user" && m.meta?.queued && !m.meta?.started_at
      )
      .map((m) => m.id)
  )
  const byId = new Map(messages.map((m) => [m.id, m]))
  for (const id of [...live, ...steered]) {
    const m = byId.get(id)
    if (m && !m.meta?.started_at) waitingIds.add(id)
  }
  const rows = messages
    .filter((m) => waitingIds.has(m.id))
    .sort((a, b) => a.id - b.id)
  if (!rows.length) return null

  // 409 = the model already read it — the queue refetch drops the row
  const cancel = (id: number) =>
    void api.agentQueueCancel(sessionId, id).catch(() => {})

  return (
    <div
      aria-label="queued messages"
      className="mx-2 mb-1.5 rounded-lg border border-border bg-muted/30 px-2 py-1.5"
    >
      <div className="mb-1 flex items-center gap-1.5 text-micro text-muted-foreground">
        <ListOrdered className="h-3 w-3" />
        <span className="font-medium">Queued · {rows.length}</span>
        <span className="text-muted-foreground/70">
          — sent when this reply finishes, in order
        </span>
      </div>
      <ol className="max-h-32 space-y-0.5 overflow-y-auto">
        {rows.map((m, i) => (
          <li
            key={m.id}
            className="group flex items-start gap-1.5 rounded px-1 py-0.5 text-xs hover:bg-muted/60"
          >
            <span className="mt-px w-3 shrink-0 text-right font-mono text-micro text-muted-foreground tabular-nums">
              {i + 1}
            </span>
            <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words">
              {m.content.replace(ATTACH_BLOCK_RE, "").trim() || "(attachment)"}
            </span>
            <button
              aria-label="cancel queued message"
              title="Cancel"
              onClick={() => cancel(m.id)}
              className="mt-px shrink-0 rounded-full text-muted-foreground transition-colors hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          </li>
        ))}
      </ol>
    </div>
  )
}
