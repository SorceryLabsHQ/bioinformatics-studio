/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState, type ComponentType } from "react"
import {
  ArrowRight,
  Check,
  ExternalLink,
  GitFork,
  History,
  Layers,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  Waypoints,
  X,
  XCircle,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { relativeTime } from "@/lib/relative-time"
import { CHAT_SESSION_MIME, DOCK_MIME } from "@/lib/rail-items"
import { BLogoIcon } from "@/components/b-logo-icon"
import { useChat } from "@/stores/chat"
import { useAgent } from "@/stores/agent"
import { useAgents } from "@/stores/agents"
import { AgentAvatar } from "@/lib/avatar"
import { Button } from "@/components/ui/button"
import { Input as RenameInput } from "@/components/ui/input"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

/** "Open in New Window" — the session lives server-side, so this is
 *  an OPEN, not a move: the tab stays here and the new window sees the
 *  same live session via ws broadcast + REST merge. */
function openInWindow(sessionId: string) {
  const url = `${location.origin}/?chat-window=${encodeURIComponent(
    sessionId
  )}`
  const api = (
    window as unknown as { electronAPI?: { openWindow?: (u: string) => void } }
  ).electronAPI
  if (api?.openWindow) api.openWindow(url)
  else window.open(url, "_blank", "width=520,height=720")
}

/* chip context-menu model — one row shape rendered data-driven */
type ChatMenuEntry =
  | { sep: true }
  | {
      label: string
      icon: ComponentType<{ className?: string }>
      danger?: boolean
      disabled?: boolean
      run: () => void
    }

const CHIP_MENU_ICON = "me-2 size-4"
const DESTRUCTIVE_ITEM = "focus:text-destructive text-destructive"

/** Chat tab strip — squared tabs in the bottom-dock (terminal) chrome
 *  with the same context-menu ops (rename / pop out / close family). */
export function ChatTabs() {
  const chats = useChat((s) => s.chats)
  const order = useChat((s) => s.order)
  const active = useChat((s) => s.active)
  const turns = useAgent((s) => s.turns)
  const [renaming, setRenaming] = useState<{
    id: string
    title: string
  } | null>(null)
  const [renameValue, setRenameValue] = useState("")
  const [deleting, setDeleting] = useState<string | null>(null)

  const commitRename = () => {
    const title = renameValue.trim()
    if (renaming && title)
      void useChat.getState().setTitle(renaming.id, title)
    setRenaming(null)
  }

  const close = (id: string) => void useChat.getState().closeChat(id)

  const confirmDelete = () => {
    const id = deleting
    setDeleting(null)
    if (id) void useChat.getState().deleteChat(id)
  }

  /* a routine's chat session shows the agent's avatar instead
   * of the generic logo — in the tab chip and the history list */
  const agents = useAgents((s) => s.agents)
  const agentsLoaded = useAgents((s) => s.loaded)
  useEffect(() => {
    if (!agentsLoaded) void useAgents.getState().load()
  }, [agentsLoaded])
  /* routine_id links fresh-chat + sub-agent sessions back to their
   * agent; chatSessionId stays the fallback for older rows */
  const agentFor = (sid: string) =>
    agents.find(
      (a) =>
        a.id === chats[sid]?.session.routine_id ||
        a.chatSessionId === sid
    )
  const agentAvatar = (sid: string, size: number) => {
    const a = agentFor(sid)
    return a ? (
      <span className="shrink-0 overflow-hidden rounded-full">
        <AgentAvatar name={a.avatarSeed || a.name} size={size} />
      </span>
    ) : null
  }

  // newest first — last_activity falls back to created_at
  const history = Object.values(chats)
    .map((c) => c.session)
    .sort((a, b) =>
      (b.last_activity ?? b.created_at).localeCompare(
        a.last_activity ?? a.created_at
      )
    )

  /* right-click menu as a flat action list — { sep } marks a section
   * break; rename/open → close family → destructive delete last */
  const menu = (id: string) => {
    const title = chats[id]?.session.title ?? ""
    const entries: ChatMenuEntry[] = [
      {
        label: "Rename",
        icon: Pencil,
        run: () => {
          setRenaming({ id, title })
          setRenameValue(title)
        },
      },
      {
        label: "Open in New Window",
        icon: ExternalLink,
        run: () => openInWindow(id),
      },
      { sep: true },
      { label: "Close", icon: XCircle, run: () => close(id) },
      {
        label: "Close Others",
        icon: Layers,
        disabled: order.length <= 1,
        run: () => void useChat.getState().closeOthers(id),
      },
      {
        label: "Close to the Right",
        icon: ArrowRight,
        disabled: order.indexOf(id) === order.length - 1,
        run: () => void useChat.getState().closeRight(id),
      },
      { sep: true },
      {
        label: "Close All",
        icon: XCircle,
        run: () => void useChat.getState().closeAll(),
      },
      { sep: true },
      /* every op above archives the chat — only this one destroys it */
      {
        label: "Delete",
        icon: Trash2,
        danger: true,
        run: () => setDeleting(id),
      },
    ]
    return (
      <ContextMenuContent className="w-[11rem]">
        {entries.map((e, i) =>
          "sep" in e ? (
            <ContextMenuSeparator key={`s${i}`} />
          ) : (
            <ContextMenuItem key={e.label} disabled={e.disabled}
              className={e.danger ? DESTRUCTIVE_ITEM : undefined}
              onClick={e.run}
            >
              <e.icon className={CHIP_MENU_ICON} />
              {e.label}</ContextMenuItem>
          )
        )}</ContextMenuContent>
    )
  }

  return (
    <>
      <div className="scrollbar-hide flex items-center gap-1 overflow-x-auto border-b border-border px-2 py-1">
        {order.map((id) => {
          const c = chats[id]
          return (
            <ContextMenu key={id}><ContextMenuTrigger asChild>
                <button
                  role="tab"
                  aria-selected={id === active}
                  draggable
                  onDragStart={(e) => {
                    /* drop the chip onto a pane to dock THIS session as
                     * a tab — DOCK_MIME lights the zones, the session
                     * payload binds the tab to this conversation. No
                     * RAIL_MIME: the chip isn't a rail item and the
                     * rails would try to move it. */
                    e.dataTransfer.setData(DOCK_MIME, "chat")
                    e.dataTransfer.setData(
                      CHAT_SESSION_MIME,
                      JSON.stringify({ id, title: c?.session.title })
                    )
                    e.dataTransfer.effectAllowed = "copy"
                  }}
                  onClick={() => void useChat.getState().activate(id)}
                  onAuxClick={(e) => {
                    if (e.button === 1) close(id)
                  }}
                  /* squared chip — same chrome as the bottom-dock
                   * terminal tabs, not a pill */
                  className={cn("group flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-3 text-xs whitespace-nowrap select-none", id === active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground")}
                >
                  {agentAvatar(id, 14) ?? (
                    <BLogoIcon className="h-3 w-3 shrink-0" />
                  )}
                  <span className="max-w-28 truncate">
                    {c?.session.title || "New chat"}
                  </span>
                  <span
                    role="button"
                    aria-label="close chat"
                    className="rounded-full p-0.5 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-background/60"
                    onClick={(e) => { e.stopPropagation(); close(id) }}
                  >
                    <X className="size-3" />
                  </span>
                </button></ContextMenuTrigger>
              {menu(id)}</ContextMenu>
          )
        })}
        <button
          aria-label="new chat"
          title="New chat"
          onClick={() => void useChat.getState().newChat()}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <DropdownMenu><DropdownMenuTrigger asChild>
            <button
              aria-label="chat history"
              title="Chat history"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            >
              <History className="h-3.5 w-3.5" />
            </button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-80">
            <DropdownMenuLabel>Chat history</DropdownMenuLabel>
            <DropdownMenuSeparator/>
            {history.length === 0 && (
              <DropdownMenuItem disabled>No chats yet</DropdownMenuItem>
            )}
            {history.map((s) => (
              <DropdownMenuItem key={s.id}
                onClick={() => void useChat.getState().openChat(s.id)}
                className="group flex items-center gap-2"
              >
                <Check className={cn("h-3.5 w-3.5 shrink-0", order.includes(s.id) ? "opacity-100" : "opacity-0")} />
                {s.forked_from && (
                  <GitFork
                    aria-label="forked chat"
                    className="h-3 w-3 shrink-0 text-muted-foreground"
                  />
                )}
                {s.id.startsWith("router:") && (
                  <Waypoints
                    aria-label="router conversation"
                    className="h-3 w-3 shrink-0 text-sky-500"
                  />
                )}
                {agentAvatar(s.id, 16)}
                <span className="min-w-0 flex-1 truncate">
                  {s.title || "New chat"}
                </span>
                {/* a turn outlives its tab — show the spinner even
                    after the chat is closed mid-stream */}
                {turns[s.id]?.running && (
                  <Loader2
                    aria-label="running"
                    className="h-3 w-3 shrink-0 animate-spin text-primary"
                  />
                )}
                <span className="shrink-0 text-micro text-muted-foreground">
                  {relativeTime(s.last_activity ?? s.created_at)}
                </span>
                {/* delete = destroy, unlike close which only archives;
                    hidden until row hover so it can't be misclicked */}
                <button
                  type="button"
                  aria-label={`delete chat ${s.title || "New chat"}`}
                  title="Delete chat"
                  onClick={(e) => { e.stopPropagation(); e.preventDefault(); void useChat.getState().deleteChat(s.id) }}
                  className="-mr-1 shrink-0 rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus:opacity-100 group-hover:opacity-100"
                >
                  <Trash2 className="size-3" />
                </button></DropdownMenuItem>
            ))}</DropdownMenuContent></DropdownMenu>
      </div>

      <Dialog
        open={renaming !== null}
        onOpenChange={(o) => !o && setRenaming(null)}
      >
        <DialogContent className="sm:max-w-[28rem]">
          <DialogHeader><DialogTitle>Rename chat</DialogTitle></DialogHeader>
          <div className="flex items-center gap-2 py-4">
            <RenameInput
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              placeholder="Enter chat name"
              className="min-w-0 flex-1"
              autoFocus
              onKeyDown={(e) => e.key === "Enter" && commitRename()}
            />
          </div>
          <DialogFooter><Button variant="secondary" onClick={() => setRenaming(null)}>Cancel</Button>
            <Button onClick={commitRename}>Save</Button></DialogFooter></DialogContent>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
      >
        <DialogContent className="sm:max-w-[28rem]">
          <DialogHeader><DialogTitle>Delete chat</DialogTitle></DialogHeader>
          <p className="py-4 text-sm text-muted-foreground">
            Permanently delete{" "}
            <span className="text-foreground">
              {(deleting && chats[deleting]?.session.title) || "this chat"}
            </span>
            ? The conversation can't be recovered.
          </p>
          <DialogFooter><Button variant="secondary" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="destructive" onClick={confirmDelete}>Delete</Button></DialogFooter></DialogContent>
      </Dialog>
    </>
  )
}
