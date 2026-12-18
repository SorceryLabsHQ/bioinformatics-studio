/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Experiments panel — every entity graph the AI agent has built
 * (db=graph): title + id + counts; clicking one opens it as an
 * editor tab. */

import { useCallback, useEffect, useState } from "react"
import {
  Copy,
  ExternalLink,
  Layers,
  Network,
  Pencil,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  UserCog,
} from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { api, type KnowledgeGraphSummary } from "@/lib/api"
import { usePanes } from "@/stores/panes"
import { useChat } from "@/stores/chat"
import { useUi } from "@/stores/ui"
import { confirmDialog } from "@/lib/confirm"
import { TintedChip } from "@/components/ui/tinted-chip"
import { tokenFor } from "@/lib/mentions"
import { requestChatFocus } from "@/lib/chat-focus"
import { cn } from "@/lib/utils"

function GraphIcon({ g }: { g: KnowledgeGraphSummary }) {
  const Icon =
    g.kind === "profile" ? UserCog : g.kind === "combined" ? Layers : Network
  /* profile keeps a fixed sky so it stays recognizable */
  if (g.kind === "profile")
    return (
      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-sky-500/15">
        <Icon className="h-3.5 w-3.5 text-sky-400" />
      </span>
    )
  return (
    <TintedChip seed={g.id}>
      <Icon className="h-3.5 w-3.5" />
    </TintedChip>
  )
}

export function ExperimentsPanel() {
  /* h-full, not flex-1 — PanelSurface mounts bodies in a BLOCK div,
   * so flex-1 resolves to nothing and the list overflows unscrollable */
  return <KnowledgeList />
}

/** the row unit — one rounded card, icon chip + two lines */
function RowCard({
  icon,
  title,
  sub,
  onClick,
  onDelete,
  deleteLabel,
  onRename,
  renameValue,
  onSendToAI,
  onDuplicate,
  cardClassName,
  cardStyle,
  testId,
}: {
  icon: React.ReactNode
  title: React.ReactNode
  sub: React.ReactNode
  onClick: () => void
  /** shows a hover trash button; the caller owns the confirmation */
  onDelete?: () => void
  deleteLabel?: string
  /** shows a hover pencil; commits via Enter/blur, Esc cancels */
  onRename?: (name: string) => void
  renameValue?: string
  /** context menu: mention-token into the chat draft, then reveal chat */
  onSendToAI?: () => void
  /** context menu: clone the item (caller owns the api call) */
  onDuplicate?: () => void
  /** extra classes on the card itself (e.g. the failed-run red border) */
  cardClassName?: string
  /** inline style on the card — the node-pattern texture lands here */
  cardStyle?: React.CSSProperties
  testId?: string
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const commit = () => {
    setEditing(false)
    onRename?.(draft.trim())
  }
  const startRename = () => {
    setDraft(renameValue ?? "")
    setEditing(true)
  }
  /* right padding only clears the hover buttons actually present —
   * two buttons need ~56px (pr-14); a single one needs none since the
   * right-aligned content (run timestamp) fades under it on hover */
  const hoverActions = (onRename ? 1 : 0) + (onDelete ? 1 : 0)
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
    <div className="group relative">
      <button
        data-testid={testId}
        onClick={onClick}
        className={cn(
          "flex w-full items-start gap-2 rounded-md border border-border/50 bg-card/60 px-2.5 py-2 text-left transition-colors hover:border-border hover:bg-accent/50",
          hoverActions === 2 ? "pr-14" : hoverActions === 1 && "pr-3",
          cardClassName
        )}
        style={cardStyle}
      >
        {icon}
        <span className="min-w-0 flex-1">
          {editing ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter") commit()
                if (e.key === "Escape") setEditing(false)
              }}
              onClick={(e) => e.stopPropagation()}
              className="w-full rounded border border-border bg-background px-1 py-0 font-mono text-xs outline-none"
            />
          ) : (
            <span className="flex items-center gap-1.5">{title}</span>
          )}
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {sub}
          </span>
        </span>
      </button>
      {onRename && !editing && (
        <button
          aria-label="Rename"
          title="Rename"
          onClick={(e) => {
            e.stopPropagation()
            startRename()
          }}
          className={cn(
            "absolute right-1.5 top-1.5 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100",
            onDelete && "right-7"
          )}
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      )}
      {onDelete && (
        <button
          aria-label={deleteLabel ?? "Delete"}
          title={deleteLabel ?? "Delete"}
          onClick={(e) => {
            e.stopPropagation()
            onDelete()
          }}
          className="absolute right-1.5 top-1.5 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/15 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={onClick}>
          <ExternalLink className="mr-2 h-4 w-4" />
          Open
        </ContextMenuItem>
        {onSendToAI && (
          <ContextMenuItem onClick={onSendToAI}>
            <Sparkles className="mr-2 h-4 w-4" />
            Send to AI
          </ContextMenuItem>
        )}
        {onRename && (
          <ContextMenuItem onClick={startRename}>
            <Pencil className="mr-2 h-4 w-4" />
            Rename
          </ContextMenuItem>
        )}
        {onDuplicate && (
          <ContextMenuItem onClick={onDuplicate}>
            <Copy className="mr-2 h-4 w-4" />
            Duplicate
          </ContextMenuItem>
        )}
        {onDelete && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              onClick={onDelete}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" />
              Delete
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** close any editor tab showing a thing that no longer exists */
function closeTabById(tabId: string) {
  const st = usePanes.getState()
  const at = st.findTab(tabId)
  if (at) st.closeTab(at.area, at.paneId, tabId)
}

/** confirm → delete → toast → close its tab → refresh */
async function confirmDelete(opts: {
  prompt: string
  run: () => Promise<unknown>
  done: string
  tabId?: string
  refresh: () => void | Promise<void>
}) {
  const ok = await confirmDialog({
    title: "Are you sure?",
    description: opts.prompt,
    confirmText: "Delete",
    destructive: true,
  })
  if (!ok) return
  try {
    await opts.run()
    if (opts.tabId) closeTabById(opts.tabId)
    toast.success(opts.done)
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e))
  }
  await opts.refresh()
}

function RefreshRow({ label, onRefresh }: { label: string; onRefresh: () => void }) {
  return (
    <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <button
        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        title="Refresh"
        onClick={onRefresh}
      >
        <RefreshCw className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

/* ── knowledge — every graph the agent has built ──────────────────────── */

function KnowledgeList() {
  const [graphs, setGraphs] = useState<KnowledgeGraphSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState("")
  const openTab = usePanes((s) => s.openTab)

  const refresh = useCallback(async () => {
    try {
      // system graphs (user patterns…) work in the backend — not cards
      setGraphs(
        (await api.agentKnowledgeGraphs()).graphs.filter((g) => !g.system)
      )
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void refresh()
    const t = setInterval(() => void refresh(), 5000)
    return () => clearInterval(t)
  }, [refresh])

  const open = (g: KnowledgeGraphSummary) =>
    openTab("editor", {
      id: `graph:${g.id}`,
      kind: "graph",
      title: g.title,
      graphId: g.id,
    })

  /* same recipe as the canvas node's Send to AI — a @graph("id") token
   * lands in the active chat's draft, then the tray opens focused */
  const sendToAI = async (g: KnowledgeGraphSummary) => {
    const chat = useChat.getState()
    try {
      const cid = chat.active ?? (await chat.newChat())
      useChat.getState().appendDraftToken(cid, tokenFor("graph", g.id))
    } catch {
      /* agent backend down — the tray still opens */
    }
    useUi.getState().openItem("chat")
    requestChatFocus()
  }

  const duplicate = (g: KnowledgeGraphSummary) =>
    void api
      .agentDuplicateKnowledgeGraph(g.id)
      .then((d) => {
        toast.success(`Duplicated as “${d.title}”`)
        void refresh()
      })
      .catch((e) => toast.error(e instanceof Error ? e.message : String(e)))

  const shown = graphs?.filter(
    (g) =>
      !q ||
      g.title.toLowerCase().includes(q.toLowerCase()) ||
      g.id.toLowerCase().includes(q.toLowerCase())
  )

  return (
    <div className="flex h-full flex-col overflow-y-auto text-xs">
      <div className="border-b border-border/60 px-2 pb-2 pt-1.5">
        <label className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3 w-3 text-muted-foreground" />
          <input
            aria-label="search graphs"
            placeholder="Filter graphs…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="h-7 w-full rounded-md border border-input bg-muted/40 pl-7 pr-2 text-xs outline-none placeholder:text-muted-foreground/60 focus-visible:ring-1 focus-visible:ring-ring"
          />
        </label>
      </div>
      <RefreshRow
        label={`${shown?.length ?? 0} of ${graphs?.length ?? 0} graph${graphs?.length === 1 ? "" : "s"}`}
        onRefresh={() => void refresh()}
      />
      {error && (
        <div className="px-3 py-2 text-red-400">Failed to load: {error}</div>
      )}
      {graphs && graphs.length === 0 && !error && (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center text-muted-foreground">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-muted/60">
            <Network className="h-5 w-5 opacity-60" />
          </span>
          <span className="font-medium">No knowledge graphs yet</span>
          <span className="max-w-52 text-[11px] leading-relaxed opacity-70">
            The agent builds a graph as it works — ask it to fetch a
            pathway or gene with ingest and it appears here.
          </span>
        </div>
      )}
      <div className="flex flex-col gap-1 p-2">
        {shown?.map((g) => (
          <RowCard
            key={g.id}
            testId={`graph-${g.id}`}
            onClick={() => open(g)}
            deleteLabel={`Delete ${g.title}`}
            onRename={
              /* main's title is fixed; profile is a fixed concept —
               * other graphs get the hover pencil */
              g.id === "main" || g.kind === "profile"
                ? undefined
                : (name) =>
                    void api
                      .agentRenameKnowledgeGraph(g.id, name)
                      .then(() => refresh())
                      .catch((e) =>
                        toast.error(
                          e instanceof Error ? e.message : String(e)
                        )
                      )
            }
            renameValue={g.title}
            onSendToAI={() => void sendToAI(g)}
            onDuplicate={
              g.kind === "profile" ? undefined : () => duplicate(g)
            }
            onDelete={() =>
              void confirmDelete({
                prompt:
                  g.kind === "profile"
                    ? "Delete your working profile? Every rule and habit the agent has learned about you will be removed."
                    : g.id === "main"
                      ? `Empty “${g.title}”? Its ${g.nodes} entities and ${g.edges} relations will be removed.`
                      : `Delete “${g.title}” (${g.nodes} entities, ${g.edges} relations)? This cannot be undone.`,
                run: () => api.agentDeleteKnowledgeGraph(g.id),
                done: g.id === "main" ? "Graph emptied" : "Graph deleted",
                tabId: `graph:${g.id}`,
                refresh,
              })
            }
            icon={<GraphIcon g={g} />}
            title={
              <>
                <span className="truncate font-medium">{g.title}</span>
                {g.kind === "profile" && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 px-1.5 text-[10px] font-normal"
                    title="Your standing rules and observed habits — shared by every chat"
                  >
                    profile
                  </Badge>
                )}
                {g.kind === "combined" && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 px-1.5 text-[10px] font-normal"
                    title={`Combined from: ${(g.members ?? []).join(", ")}`}
                  >
                    combined · {g.members?.length ?? 0}
                  </Badge>
                )}
              </>
            }
            sub={
              <>
                <span className="truncate font-mono">{g.id}</span>
                <span className="shrink-0 text-muted-foreground/50">·</span>
                <span className="shrink-0">
                  {g.nodes} entities · {g.edges} relations
                </span>
              </>
            }
          />
        ))}
        {shown && shown.length === 0 && graphs && graphs.length > 0 && (
          <div className="px-2 py-3 text-muted-foreground/70">
            No graphs match “{q}”.
          </div>
        )}
      </div>
    </div>
  )
}

