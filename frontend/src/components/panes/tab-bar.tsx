/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { createElement, useEffect, useState, type ComponentType } from "react"
import { saveTab } from "@/lib/editor-bridge"
import {
  ArrowRight,
  Box,
  ChevronDown,
  Copy,
  ExternalLink,
  FileCode2,
  FileDiff,
  FolderSearch,
  Layers,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Network,
  Terminal,
  X,
  XCircle,
  Zap,
} from "lucide-react"
import { cn, copyText } from "@/lib/utils"
import { BLogoIcon } from "@/components/b-logo-icon"
import { AgentAvatar } from "@/lib/avatar"
import { useAgents } from "@/stores/agents"
import { absPath, useExplorer } from "@/stores/explorer"
import { fileIcon } from "@/components/explorer/file-icons"
import { useChat } from "@/stores/chat"
import { usePanes, type AreaId, type Pane, type PaneTab } from "@/stores/panes"
import { useWorkbench } from "@/lib/workbench"
import { useSyncedValue } from "@/lib/setting-sync"
import { useUi } from "@/stores/ui"
import { useCanvas } from "@/components/editor/canvas/store"
import { TerminalStats } from "@/components/terminal/terminal-stats"
import { Button } from "@/components/ui/button"
import { Input as RenameInput } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

export function tabIcon(tab: PaneTab) {
  if (tab.kind === "diff") return FileDiff
  if (tab.kind === "graph") return Network
  /* the chat tab wears the same brand mark as the rail icon the user
   *  dragged it from */
  if (tab.kind === "chat") return BLogoIcon
  // terminal tabs carry their backend in the id ("tmux:…" / "term:…") —
  // mirror the dropdown's icons so tab types read at a glance
  if (tab.kind === "terminal")
    return tab.id.startsWith("tmux:") ? Zap : Terminal
  if (tab.kind === "file") return fileIcon(tab.title, "file")
  return FileCode2
}

/* a docked chat session that belongs to an agent wears the agent's
 * face — the plain B mark stays for the rail-icon dock and human chats.
 * The agents list lazy-loads once (the flag stops every mounted tab
 * icon kicking off its own fetch). */
let agentsLoading = false
function TabIcon({
  tab,
  className,
  size = 14,
}: {
  tab: PaneTab
  className?: string
  size?: number
}) {
  const agent = useAgents((s) =>
    tab.kind === "chat" && tab.sessionId
      ? s.agents.find((a) => a.chatSessionId === tab.sessionId)
      : undefined
  )
  useEffect(() => {
    const st = useAgents.getState()
    if (agent || st.loaded || agentsLoading) return
    agentsLoading = true
    void st.load().finally(() => {
      agentsLoading = false
    })
  }, [agent])
  if (agent)
    return (
      <span className="shrink-0 overflow-hidden rounded-full">
        <AgentAvatar name={agent.avatarSeed || agent.name} size={size} />
      </span>
    )
  return createElement(tabIcon(tab), { className })
}

const PIN_KEY = "sorcery-terminal-pinned"

/** Run-status marker for .runbook file tabs — a spinner while the run
 * is in flight, a status dot after it settles. Reads the canvas doc's
 * ephemeral run state (tabs with no canvas doc show nothing). */
const RUN_TERMINAL = new Set(["completed", "failed", "cancelled"])

function RunbookBadge({ tabId }: { tabId: string }) {
  const status = useCanvas((s) => s.docs[tabId]?.run?.status)
  if (!status || RUN_TERMINAL.has(status)) return null
  return (
    <Loader2
      className="h-3 w-3 shrink-0 animate-spin text-emerald-500"
      aria-label={`run ${status}`}
      role="status"
    />
  )
}

const isRunbookTab = (tab: PaneTab) =>
  tab.kind === "file" && tab.title.endsWith(".runbook")

/* tab context-menu model — rendered by the data-driven builder in
 * TabBar so every menu row shares one shape */
type TabMenuEntry =
  | { sep: true }
  | {
      label: string
      icon: ComponentType<{ className?: string }>
      danger?: boolean
      disabled?: boolean
      run: () => void
    }

const ACTION_ICON = "me-2 size-4"
const DANGER_ITEM = "focus:text-destructive text-destructive"

export function TabBar({ area, pane }: { area: AreaId; pane: Pane }) {
  const activate = usePanes((s) => s.activate)
  const closeTab = usePanes((s) => s.closeTab)
  const patchTab = usePanes((s) => s.patchTab)
  const beginDrag = usePanes((s) => s.beginDrag)
  const endDrag = usePanes((s) => s.endDrag)
  const newTab = usePanes((s) => s.newTab)

  const [pinnedTabs, setPinnedTabs] = useSyncedValue<Set<string>>(
    "layout.pinnedTab",
    PIN_KEY,
    new Set(),
    {
      parse: (v) => {
        if (typeof v === "string")
          try { v = JSON.parse(v) } catch { return null }
        return Array.isArray(v) ? new Set(v.filter((x) => typeof x === "string")) : null
      },
      serialize: (s) => [...s],
    }
  )
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(
    null
  )
  const [renameValue, setRenameValue] = useState("")
  const [closingPinned, setClosingPinned] = useState<PaneTab[]>([])

  // any number of tabs can stay pinned — the set accumulates. Pinning
  // also hardens a preview tab: without it the next single-click file
  // open would close and replace the pinned tab (same patch
  // workbench.pin does for double-click).
  const togglePin = (id: string) => {
    const next = new Set(pinnedTabs)
    if (next.has(id)) next.delete(id)
    else {
      next.add(id)
      patchTab(id, { preview: false })
    }
    setPinnedTabs(next)
  }

  const commitRename = () => {
    const title = renameValue.trim()
    if (renaming && title) patchTab(renaming.id, { title })
    setRenaming(null)
  }

  // dirty file tabs go through the close-guard dialog; terminal tabs
  // kill their backend pty session (otherwise the shell leaks)
  const doClose = (tab: PaneTab) => {
    if (tab.kind === "terminal") {
      void fetch(`/api/terminal/sessions/${encodeURIComponent(tab.id)}`, {
        method: "DELETE",
      }).catch(() => {})
      return closeTab(area, pane.id, tab.id)
    }
    /* a session-bound chat tab came from the chip strip — closing it
     * moves the conversation BACK (un-archives into the strip), the
     * symmetric end of the chip→pane drag */
    if (tab.kind === "chat" && tab.sessionId)
      void useChat.getState().openChat(tab.sessionId)
    if (tab.kind !== "file") return closeTab(area, pane.id, tab.id)
    if (tab.dirty) useUi.getState().setClosingTab(tab.id)
    else useWorkbench.getState().closeFile(tab.id)
  }

  /* a pinned tab asks first — on confirm it unpins AND closes (the
   * pin must not outlive its tab or the next pin reads a ghost). Bulk
   * closes queue a prompt per pinned tab so none is silently kept. */
  const requestClose = (tab: PaneTab) => {
    if (pinnedTabs.has(tab.id)) {
      setClosingPinned((q) =>
        q.some((t) => t.id === tab.id) ? q : [...q, tab]
      )
      return
    }
    doClose(tab)
  }

  const confirmPinnedClose = () => {
    const t = closingPinned[0]
    setClosingPinned((q) => q.slice(1))
    if (!t) return
    const next = new Set(pinnedTabs)
    next.delete(t.id)
    setPinnedTabs(next)
    doClose(t)
  }

  const pinnedCloseDialog = (
    <Dialog
      open={closingPinned.length > 0}
      onOpenChange={(o) => !o && setClosingPinned([])}
    >
      <DialogContent className="sm:max-w-[28rem]">
        <DialogHeader><DialogTitle>Close pinned tab?</DialogTitle></DialogHeader>
        <p className="text-sm text-muted-foreground">
          &ldquo;{closingPinned[0]?.title}&rdquo; is pinned — closing it
          also unpins it.
        </p>
        <DialogFooter><Button variant="secondary" onClick={() => setClosingPinned([])}>
            Cancel
          </Button>
          <Button onClick={confirmPinnedClose}>Close anyway</Button></DialogFooter></DialogContent>
    </Dialog>
  )

  const closeOthers = (id: string) =>
    pane.tabs.filter((t) => t.id !== id).forEach(requestClose)
  const closeRight = (id: string) =>
    pane.tabs
      .slice(pane.tabs.findIndex((t) => t.id === id) + 1)
      .forEach(requestClose)
  const closeAll = () => pane.tabs.forEach(requestClose)

  // Move to New Window — a bare window reattaches to the same backend
  // pty (?terminal-window=<tab-id>) or reopens the file's buffer
  // (?file-ws/?file-path). Terminal tabs close WITHOUT killing the
  // session (that's what makes it a move, not a respawn); file tabs go
  // through closeFile so the buffer is dropped cleanly — the new window
  // re-reads from disk. Dirty file tabs save first: their edits live in
  // this window's memory — they're saved first, then the tab moves.
  const canMove = (tab: PaneTab) =>
    tab.kind === "terminal" ||
    tab.kind === "campaign" ||
    (tab.kind === "file" && !!tab.ws && !!tab.path)

  const moveToNewWindow = async (tab: PaneTab) => {
    // unsaved edits live in this window's memory — flush them to disk so
    // the new window (which re-reads from disk) sees them; if the save
    // doesn't land (conflict/error) stay put rather than lose edits
    if (tab.kind === "file" && tab.dirty) {
      await saveTab(tab.id).catch(() => {})
      if (useWorkbench.getState().getTab(tab.id)?.dirty) return
    }
    const url =
      tab.kind === "terminal"
        ? `${location.origin}/?terminal-window=${encodeURIComponent(
            tab.id
          )}&name=${encodeURIComponent(tab.title)}`
        : tab.kind === "campaign"
          ? `${location.origin}/?campaign-window=${encodeURIComponent(
              tab.campaignId!
            )}&name=${encodeURIComponent(tab.title)}`
        : `${location.origin}/?file-ws=${encodeURIComponent(
            tab.ws!
          )}&file-path=${encodeURIComponent(tab.path!)}`
    const api = (
      window as unknown as { electronAPI?: { openWindow?: (u: string) => void } }
    ).electronAPI
    if (api?.openWindow) api.openWindow(url)
    else window.open(url, "_blank", "width=900,height=600")
    if (tab.kind === "file") useWorkbench.getState().closeFile(tab.id)
    else closeTab(area, pane.id, tab.id)
  }

  /* The tab's right-click menu is a flat action list — sections are
   * separated by { sep } markers and rendered data-driven below.
   * Layout: pin → rename → close family → file extras → pop-out. */
  const tabMenu = (tab: PaneTab, pinned: boolean, withPin: boolean,
                   withRename: boolean) => {
    const entries: TabMenuEntry[] = []
    /* every tab pins — the set accumulates, no single-pin limit */
    if (withPin)
      entries.push(
        {
          label: pinned ? "Unpin tab" : "Pin tab",
          icon: pinned ? PinOff : Pin,
          run: () => togglePin(tab.id),
        },
        { sep: true },
      )
    /* rename stays a terminal-only affordance — renaming a file tab
     * wouldn't rename the file on disk */
    if (withRename)
      entries.push(
        {
          label: "Rename",
          icon: Pencil,
          run: () => {
            setRenaming({ id: tab.id, title: tab.title })
            setRenameValue(tab.title)
          },
        },
        { sep: true },
      )
    entries.push(
      { label: "Close", icon: XCircle, run: () => requestClose(tab) },
      {
        label: "Close Others",
        icon: Layers,
        disabled: pane.tabs.length <= 1,
        run: () => closeOthers(tab.id),
      },
      {
        label: "Close to the Right",
        icon: ArrowRight,
        disabled:
          pane.tabs.findIndex((t) => t.id === tab.id) ===
          pane.tabs.length - 1,
        run: () => closeRight(tab.id),
      },
      { sep: true },
      { label: "Close All", icon: XCircle, danger: true, run: closeAll },
    )
    if (tab.kind === "file" && tab.ws && tab.path !== undefined)
      entries.push(
        { sep: true },
        {
          label: "Reveal in Explorer",
          icon: FolderSearch,
          run: () => {
            useUi.getState().openItem("files")
            void useExplorer.getState().reveal(tab.ws!, tab.path!)
          },
        },
        {
          label: "Copy Path",
          icon: Copy,
          run: () => void copyText(absPath(tab.ws!, tab.path!)),
        },
        {
          label: "Copy Relative Path",
          icon: Copy,
          run: () => void copyText(tab.path!),
        },
      )
    if (
      tab.kind === "terminal" ||
      tab.kind === "file" ||
      tab.kind === "campaign"
    )
      entries.push(
        { sep: true },
        {
          label: "Move to New Window",
          icon: ExternalLink,
          disabled: !canMove(tab),
          run: () => void moveToNewWindow(tab),
        },
      )
    return (
      <ContextMenuContent className="w-[14rem]">
        {entries.map((e, i) =>
          "sep" in e ? (
            <ContextMenuSeparator key={`s${i}`} />
          ) : (
            <ContextMenuItem key={e.label} disabled={e.disabled}
              className={e.danger ? DANGER_ITEM : undefined}
              onClick={e.run}
            >
              <e.icon className={ACTION_ICON} />
              {e.label}</ContextMenuItem>
          )
        )}</ContextMenuContent>
    )
  }

  /* -- bottom dock: scrollable pill tabs + pinned action cluster ------
   *  tabs scroll horizontally under an edge fade; the new-terminal
   *  split button and stats stay fixed at the right edge. */
  if (area === "bottom") {
    return (
      <TooltipProvider><>

          <div className="flex w-full shrink-0 items-center gap-2 border-b px-2 py-1">
            <div className="relative min-w-0 flex-1">
              <div className="scrollbar-hide flex items-center gap-1 overflow-x-auto pr-8">
                {pane.tabs.map((tab) => {
                  const pinned = pinnedTabs.has(tab.id)
                  const active = tab.id === pane.active
                  return (
                    <ContextMenu key={tab.id}><ContextMenuTrigger asChild>
                        <div
                          role="tab"
                          aria-selected={active}
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = "move"
                            e.dataTransfer.setData(
                              "application/x-sorcery-tab",
                              tab.id
                            )
                            beginDrag(area, pane.id, tab)
                          }}
                          onDragEnd={endDrag}
                          onClick={() => activate(area, pane.id, tab.id)}
                          onAuxClick={(e) => {
                            if (e.button === 1) requestClose(tab)
                          }}
                          title={`${tab.title}${pinned ? " (pinned)" : ""}`}
                          className={cn("group flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-3 text-xs select-none", active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground", pinned && "ring-1 ring-primary/40")}
                        >
                          <TabIcon tab={tab} className="h-3 w-3 shrink-0" size={12} />
                          {pinned && (
                            <Pin className="h-2.5 w-2.5 shrink-0 text-primary" />
                          )}
                          <span className={cn("max-w-28 truncate", tab.preview && "italic")}>
                            {tab.title}
                          </span>
                          {tab.dirty && (
                            <span className="bg-primary h-1.5 w-1.5 shrink-0 rounded-full" />
                          )}
                          <button
                            className="rounded-full p-0.5 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-background/60"
                            onClick={(e) => { e.stopPropagation(); requestClose(tab) }}
                          >
                            <X className="size-3" />
                          </button>
                        </div></ContextMenuTrigger>
                      {tabMenu(tab, pinned, true, true)}</ContextMenu>
                  )
                })}
              </div>
              <div className="from-background pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l to-transparent" />
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <div className="items-center flex">
                <Tooltip><TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 rounded-r-none"
                      onClick={() => newTab("bottom", "bash")}
                    >
                      <Terminal className="h-4 w-4" />
                    </Button></TooltipTrigger>
                  <TooltipContent><p>New Bash Terminal</p></TooltipContent>
                </Tooltip>
                <DropdownMenu><DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-5 rounded-l-none border-l border-border/50 px-0"
                    >
                      <ChevronDown className="size-3" />
                    </Button></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-52">
                    <DropdownMenuLabel>{"New Terminal"}</DropdownMenuLabel>
                    <DropdownMenuSeparator/><DropdownMenuGroup>
                      <DropdownMenuItem onClick={() => newTab("bottom", "tmux")}>
                        <Zap className="me-2 size-4" />
                        <span className="flex-1">Tmux</span>
                        <span className="text-muted-foreground text-xs">
                          persistent
                        </span></DropdownMenuItem>
                      <DropdownMenuItem onClick={() => newTab("bottom", "bash")}>
                        <Box className="me-2 size-4" />
                        <span className="flex-1">Bash</span>
                        <span className="text-muted-foreground text-xs">
                          ephemeral
                        </span></DropdownMenuItem>
                    </DropdownMenuGroup></DropdownMenuContent></DropdownMenu>
              </div>
              <Separator orientation="vertical" decorative />
              <TerminalStats />
            </div>
          </div>

          {/* rename dialog — terminals are auto-named term-N/tmux-N */}
          <Dialog
            open={renaming !== null}
            onOpenChange={(o) => !o && setRenaming(null)}
          >
            <DialogContent className="sm:max-w-[28rem]">
              <DialogHeader><DialogTitle>{"Rename Terminal Tab"}</DialogTitle></DialogHeader>
              <div className="flex items-center gap-2 py-4">
                <RenameInput
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  placeholder="Type a new name"
                  className="min-w-0 flex-1"
                  autoFocus
                  onKeyDown={(e) => e.key === "Enter" && commitRename()}
                />
              </div>
              <DialogFooter><Button variant="secondary" onClick={() => setRenaming(null)}>Cancel</Button>
                <Button onClick={commitRename}>Save</Button></DialogFooter></DialogContent>
          </Dialog>
          {pinnedCloseDialog}
        </></TooltipProvider>
    )
  }

  /* -- editor area: VS Code-style full-height tabs -------------------- */
  return (
    <>
      <div className="flex h-9 shrink-0 items-stretch border-b border-border bg-card">
        {/* tab strip scrolls internally so the + button can never be
         *  pushed off the bar, no matter how many tabs exist */}
        <div className="relative min-w-0">
          <div className="scrollbar-hide flex h-full items-stretch overflow-x-auto">
            {pane.tabs.map((tab) => {
              const pinned = pinnedTabs.has(tab.id)
              const active = tab.id === pane.active
              return (
                <ContextMenu key={tab.id}><ContextMenuTrigger asChild>
                    <div
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move"
                      e.dataTransfer.setData(
                        "application/x-sorcery-tab",
                        tab.id
                      )
                      beginDrag(area, pane.id, tab)
                    }}
                    onDragEnd={endDrag}
                    onClick={() => activate(area, pane.id, tab.id)}
                    onAuxClick={(e) => {
                      if (e.button === 1) requestClose(tab)
                    }}
                    title={`${tab.title}${pinned ? " (pinned)" : ""}`}
                    /* the top accent marks focus; the bottom shadow
                     * paints over the bar's hairline so the tab merges
                     * into the editor surface below it */
                    className={cn("group flex shrink-0 cursor-pointer items-center gap-1.5 border-r border-border px-3 text-xs select-none", active ? "bg-background text-foreground shadow-[inset_0_2px_0_var(--primary),0_1px_0_0_var(--background)]" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground")}
                  >
                    <TabIcon tab={tab} className="h-3.5 w-3.5 shrink-0" size={14} />
                    {pinned && (
                      <Pin className="h-2.5 w-2.5 shrink-0 text-primary" />
                    )}
                    <span className={cn("whitespace-nowrap", tab.preview && "italic")}>
                      {tab.title}
                    </span>
                    {isRunbookTab(tab) && <RunbookBadge tabId={tab.id} />}
                    {tab.dirty && (
                      <span className="bg-primary h-1.5 w-1.5 rounded-full group-hover:hidden" />
                    )}
                    <button
                      onClick={(e) => { e.stopPropagation(); requestClose(tab) }}
                      className={cn("rounded p-0.5 transition-opacity hover:bg-accent", tab.dirty ? "hidden group-hover:block" : "opacity-0 group-hover:opacity-100")}
                    >
                      <X className="size-3" />
                    </button>
                  </div></ContextMenuTrigger>
                  {tabMenu(tab, pinned, true, false)}</ContextMenu>
              )
            })}
          </div>
          <div className="from-card pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l to-transparent" />
        </div>
        <button
          onClick={() => newTab(area)}
          title="New tab"
          className="flex shrink-0 items-center px-2 text-muted-foreground transition-colors hover:text-foreground"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <div className="flex-1" />
      </div>

      <Dialog
        open={renaming !== null}
        onOpenChange={(o) => !o && setRenaming(null)}
      >
        <DialogContent className="sm:max-w-[28rem]">
          <DialogHeader><DialogTitle>Rename tab</DialogTitle></DialogHeader>
          <div className="flex items-center gap-2 py-4">
            <RenameInput
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              placeholder="Type a new name"
              className="min-w-0 flex-1"
              autoFocus
              onKeyDown={(e) => e.key === "Enter" && commitRename()}
            />
          </div>
          <DialogFooter><Button variant="secondary" onClick={() => setRenaming(null)}>Cancel</Button>
            <Button onClick={commitRename}>Save</Button></DialogFooter></DialogContent>
      </Dialog>
      {pinnedCloseDialog}
    </>
  )
}
