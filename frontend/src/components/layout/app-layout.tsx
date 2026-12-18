/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useRef, useState, type RefObject } from "react"
import type { Layout, PanelImperativeHandle } from "react-resizable-panels"
import { Settings } from "lucide-react"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import { Rail, RailButton } from "@/components/layout/rail"
import { TitleBar } from "@/components/title-bar"
import { TransferIndicator } from "@/components/layout/transfer-indicator"
import { InstallIndicator } from "@/components/layout/install-indicator"
import { LeftPanel } from "@/components/layout/panels/left-panel"
import { EditorPanel } from "@/components/layout/panels/editor-panel"
import { TerminalPanel } from "@/components/layout/panels/terminal-panel"
import { RightPanel } from "@/components/layout/panels/right-panel"
import { PANEL_ITEMS } from "@/components/layout/panel-items"
import { SettingsDialog } from "@/components/settings/settings-dialog"
import { CommandPalette } from "@/components/command-palette"
import { AgentsDialog } from "@/components/chat/agents-dialog"
import { UserAvatar } from "@/components/user-avatar"
import { useUi } from "@/stores/ui"
import { useChat } from "@/stores/chat"
import {
  PANEL_ITEM_IDS,
  defaultSide,
  normalizePins,
  sideOf,
  surfaceItem,
  togglePinned,
  type PanelItemId,
  type PanelSide,
} from "@/lib/rail-items"
import { useSyncedValue } from "@/lib/setting-sync"
import { usePanes, type PersistedPanes } from "@/stores/panes"
import { useWorkbench } from "@/lib/workbench"
import { api } from "@/lib/api"
import { registerBuiltinSurfaces, registerSurface } from "@/lib/studio"
import { StudioSpotlight } from "@/components/studio/spotlight"
import { HelpMenu } from "@/components/layout/help-menu"
import { ReviewCard } from "@/components/layout/review-card"
import { TourProvider } from "@/components/tour/tour"
import { QuickstartTour } from "@/components/tour/quickstart-tour"
import { RunbookTour } from "@/components/tour/runbook-tour"
import { openHubWindow } from "@/stores/hub"

/** domain ops on the chat surface — `rename` lets the agent label its
 * own session (call chat {op:"rename", title, [session_id]}). Written
 * WITHOUT the auto flag — an explicit rename is user-owned, the
 * auto-titler never revises it. */
async function chatCall(
  op: string,
  args: Record<string, unknown>
): Promise<unknown> {
  if (op === "rename") {
    const sid =
      (typeof args.session_id === "string" && args.session_id) ||
      useChat.getState().active
    const title = String(args.title ?? "").trim()
    if (!sid)
      throw new Error("rename needs a session (session_id or an active chat)")
    if (!title) throw new Error("rename needs {title}")
    await useChat.getState().setTitle(sid, title)
    return { renamed: sid, title }
  }
  throw new Error("chat ops: rename")
}

const LAYOUT_MAIN = "ui.layout.main"
const LAYOUT_CENTER = "ui.layout.center"
const PANES_KEY = "ui.panes"

export function AppLayout() {
  const railItems = useUi((s) => s.railItems)
  const active = useUi((s) => s.active)
  const setActive = useUi((s) => s.setActive)
  const moveRailItem = useUi((s) => s.moveRailItem)
  const openSignal = useUi((s) => s.openSignal)
  const settingsOpen = useUi((s) => s.settingsOpen)
  const setSettingsOpen = useUi((s) => s.setSettingsOpen)
  const agentsOpen = useUi((s) => s.agentsOpen)
  const agentsCreate = useUi((s) => s.agentsCreate)
  // Panel layout is backend-owned (workspace scope) — refresh restores it.
  const [layout, setLayout] = useState<{ main?: Layout; center?: Layout }>()
  const leftRef = useRef<PanelImperativeHandle | null>(null)
  const rightRef = useRef<PanelImperativeHandle | null>(null)
  const bottomRef = useRef<PanelImperativeHandle | null>(null)

  /* pinned rail items — up to one per rail. On load (and on a pin
   * change pushed from another window) each pinned item is selected
   * and its panel revealed. Synced across windows/machines via the
   * backend settings store (localStorage boot → backend truth → live
   * ws pushes), same contract as every useSyncedValue. */
  const [pinned, setPinned] = useSyncedValue<PanelItemId[]>(
    "layout.sidebarPin",
    "sorcery-pinned-activity",
    [],
    {
      parse: (v) => normalizePins(v),
      serialize: (v) => v,
    }
  )
  const railsReady = useUi((s) => s.railItemsHydrated)

  /* what each panel actually renders — `active` is sticky (an emptied
   * rail keeps the remembered selection for when an item returns), so
   * the rendered item is derived from the live placement. Without this
   * the panel keeps showing its last surface after the rail emptied —
   * e.g. chat dragged left still visible on the right. */
  const leftItem = surfaceItem(railItems, "left", active.left)
  const rightItem = surfaceItem(railItems, "right", active.right)

  /* a rail with nothing renderable collapses its panel; an item
   * arriving on an empty rail reveals it again. First pass only
   * collapses — expanding on load would stomp the persisted layout. */
  const prevHas = useRef<{ left: boolean; right: boolean } | null>(null)
  useEffect(() => {
    if (!layout || !railsReady) return
    const prev = prevHas.current
    prevHas.current = { left: leftItem !== null, right: rightItem !== null }
    const sync = (
      ref: RefObject<PanelImperativeHandle | null>,
      was: boolean | undefined,
      has: boolean
    ) => {
      if (has && was === false) ref.current?.expand()
      else if (!has && was !== false) ref.current?.collapse()
    }
    sync(leftRef, prev?.left, leftItem !== null)
    sync(rightRef, prev?.right, rightItem !== null)
  }, [leftItem, rightItem, layout, railsReady])

  useEffect(() => {
    api
      .settings("workspace")
      .then((s) => {
        setLayout({
          main: s[LAYOUT_MAIN] as Layout | undefined,
          center: s[LAYOUT_CENTER] as Layout | undefined,
        })
        usePanes.getState().hydrate(s[PANES_KEY] as PersistedPanes)
        useWorkbench.getState().hydrateBackups(s["ui.editor-backups"])
        void useWorkbench.getState().restoreBuffers()
      })
      .catch(() => {
        setLayout({})
        usePanes.getState().hydrate(null)
      })
  }, [])

  // rail placement is backend-owned (user scope) — hydrate + cross-window sync
  useEffect(() => useUi.getState().syncRailItems(), [])

  /* reveal each newly-pinned item — runs on load (once the resizable
   * panels exist and the backend rail placement has hydrated) and on
   * every pin change, including settings.changed pushes from other
   * windows. Unpinning reveals nothing; a pin swap reveals the new id.
   * The first pass only SELECTS pinned items: expanding on load would
   * stomp the persisted layout — a user-closed panel must stay closed
   * across refresh (and its expand would re-save it open). */
  const prevPins = useRef<PanelItemId[] | null>(null)
  useEffect(() => {
    if (!layout || !railsReady) return
    if (prevPins.current === null) {
      prevPins.current = pinned
      for (const id of pinned) useUi.getState().setActive(sideOf(railItems, id), id)
      return
    }
    const added = pinned.filter((id) => !prevPins.current!.includes(id))
    prevPins.current = pinned
    for (const id of added) useUi.getState().openItem(id)
  }, [pinned, layout, railsReady, railItems])

  const saveLayout = useMemo(() => {
    const timers = new Map<string, number>()
    return (key: string, l: Layout) => {
      clearTimeout(timers.get(key))
      timers.set(
        key,
        window.setTimeout(() => api.setSetting(key, l, "workspace").catch(() => {}), 400)
      )
    }
  }, [])

  const onLayout =
    (key: string) =>
    (l: Layout, meta: { requestedLayout?: Layout }) =>
      saveLayout(key, meta.requestedLayout ?? l)

  const selectItem = (side: PanelSide) => (id: PanelItemId) => {
    const panel = (side === "left" ? leftRef : rightRef).current
    // the Extension Hub is a standalone page, not a panel — clicking
    // opens it in a new browser tab (?hub-window=1)
    if (id === "hub") {
      openHubWindow()
      return
    }
    if (id === active[side]) {
      if (panel?.isCollapsed()) panel.expand()
      else panel?.collapse()
      return
    }
    setActive(side, id)
    panel?.expand()
  }

  // an outside action asked for an item (e.g. "Send to AI" on a node) —
  // reveal the panel on its side even when it was collapsed
  useEffect(() => {
    if (!openSignal.seq) return
    ;(openSignal.side === "left" ? leftRef : rightRef).current?.expand()
  }, [openSignal])

  /* global panel shortcuts — VS Code muscle memory: Cmd/Ctrl+B toggles
   * the left sidebar, Ctrl+` the bottom (terminal) dock. Same
   * collapse/expand the studio surfaces use, so state, layout
   * persistence and agent-driven toggles stay consistent. */
  useEffect(() => {
    const toggle = (r: PanelImperativeHandle | null) => {
      if (!r) return
      if (r.isCollapsed()) r.expand()
      else r.collapse()
    }
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey &&
          e.key.toLowerCase() === "b") {
        e.preventDefault()
        toggle(leftRef.current)
        return
      }
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey &&
          e.code === "Backquote") {
        e.preventDefault()
        toggle(bottomRef.current)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  /* studio_control — register the chrome surfaces this layout owns:
   * panels (toggle/resize/state) and rail items (select). The
   * agent reaches them through one declared registry, never simulated
   * clicks. Builtin dialog surfaces self-register inside. */
  useEffect(() => {
    const unBuiltin = registerBuiltinSurfaces()
    const panels: (["left" | "right" | "bottom", typeof leftRef])[] = [
      ["left", leftRef],
      ["right", rightRef],
      ["bottom", bottomRef],
    ]
    const unsubs = panels.map(([id, ref]) =>
      registerSurface({
        id: `panel:${id}`,
        kind: "panel",
        label: `${id} panel`,
        keywords: [id, "sidebar", "drawer", id === "bottom" ? "terminal" : "panel"],
        open: async () => ref.current?.expand(),
        toggle: () => {
          const r = ref.current
          if (!r) return
          if (r.isCollapsed()) r.expand()
          else r.collapse()
        },
        resize: (size) => ref.current?.resize(size),
        getState: () => ({
          expanded: ref.current ? !ref.current.isCollapsed() : null,
          size: ref.current?.getSize(),
        }),
      })
    )
    /* one surface per rail item — id/kind keep each item's default home
     * (activity:* left, tray:* right) so agent references stay stable
     * when an item is dragged across; parent follows the live side */
    unsubs.push(
      ...PANEL_ITEM_IDS.map((id) =>
        registerSurface({
          id: `${defaultSide(id) === "left" ? "activity" : "tray"}:${id}`,
          kind: defaultSide(id) === "left" ? "activity" : "tray",
          label: PANEL_ITEMS[id]?.label ?? id,
          parent: `panel:${sideOf(railItems, id)}`,
          open: async () => {
            useUi.getState().openItem(id)
          },
          select: () => {
            useUi.getState().openItem(id)
          },
          call: id === "chat" ? chatCall : undefined,
          getState: () => {
            const s = useUi.getState()
            return {
              active: s.active[sideOf(s.railItems, id)] === id,
              ...(id === "chat"
                ? { ops: ["rename"], session: useChat.getState().active }
                : {}),
            }
          },
        })
      )
    )
    /* stable `chat` alias — the model's natural name for the chat
     * surface wherever the panel item currently lives */
    unsubs.push(
      registerSurface({
        id: "chat",
        kind: "tray",
        label: "Chat",
        keywords: ["conversation", "session", "assistant", "rename", "title"],
        open: async () => useUi.getState().openItem("chat"),
        select: () => useUi.getState().openItem("chat"),
        call: chatCall,
        getState: () => ({
          ops: ["rename"],
          active_session: useChat.getState().active,
        }),
      })
    )
    return () => {
      unBuiltin()
      unsubs.forEach((u) => u())
    }
    // registrations proxy through refs + getState reads live stores —
    // only railItems is captured (item parents follow drag moves)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [railItems])

  return (
    <TourProvider>
    <div className="flex h-svh w-screen flex-col overflow-hidden bg-background">
      {/* mac desktop shell: traffic lights float over this strip
          (hiddenInset) — it's the drag region + update badge */}
      <TitleBar />
      <div className="flex min-h-0 flex-1">
      <Rail
        side="left"
        items={railItems.left}
        active={active.left}
        pinnedIds={pinned}
        onSelect={selectItem("left")}
        onTogglePin={(id) => {
          const next = togglePinned(pinned, id, railItems)
          setPinned(next.length ? next : null)
        }}
        onMove={(id, side, i) => moveRailItem(id, side, i)}
        footer={
          <>
            <InstallIndicator />
            <TransferIndicator />
            <RailButton
              size="lg"
              tooltipSide="right"
              label="Settings"
              data-tour="settings"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings className="h-4 w-4" />
            </RailButton>
            <RailButton
              size="lg"
              tooltipSide="right"
              label="Account"
              onClick={() => setSettingsOpen(true, "account")}
            >
              <UserAvatar className="h-8 w-8" />
            </RailButton>
          </>
        }
      />
      {layout && (
      <ResizablePanelGroup
        orientation="horizontal"
        className="flex-1"
        defaultLayout={layout.main}
        onLayoutChanged={onLayout(LAYOUT_MAIN)}
      >
        <ResizablePanel
          id="left"
          panelRef={leftRef}
          defaultSize="48%"
          minSize="8vw"
          collapsedThreshold="4vw"
          collapsible
        >
          <LeftPanel item={leftItem} />
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel id="center" defaultSize="62%">
          <ResizablePanelGroup
            orientation="vertical"
            defaultLayout={layout.center}
            onLayoutChanged={onLayout(LAYOUT_CENTER)}
          >
            <ResizablePanel id="editor" defaultSize="68%" minSize="30%">
              <EditorPanel />
            </ResizablePanel>
            <ResizableHandle withHandle />
            <ResizablePanel
              id="terminal"
              panelRef={bottomRef}
              defaultSize="32%"
              minSize="10%"
              collapsible
            >
              <TerminalPanel />
            </ResizablePanel>
          </ResizablePanelGroup>
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel
          id="right"
          panelRef={rightRef}
          defaultSize="20%"
          minSize="14%"
          collapsible
        >
          <RightPanel item={rightItem} />
        </ResizablePanel>
      </ResizablePanelGroup>
      )}
      <Rail
        side="right"
        items={railItems.right}
        active={active.right}
        pinnedIds={pinned}
        onSelect={selectItem("right")}
        onTogglePin={(id) => {
          const next = togglePinned(pinned, id, railItems)
          setPinned(next.length ? next : null)
        }}
        onMove={(id, side, i) => moveRailItem(id, side, i)}
      />
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      <CommandPalette />
      {/* global Agents surface — the composer trigger has its own;
          this one answers the command palette / deep links */}
      <AgentsDialog
        open={agentsOpen}
        onOpenChange={(v) => useUi.getState().setAgentsOpen(v)}
        autoCreate={agentsCreate}
      />
      <StudioSpotlight />
      {/* floating help entry — bottom-left, clear of the rail */}
      <HelpMenu />
      {/* survey prompt — floats above the help pill, dismisses per id */}
      <ReviewCard />
      {/* first-run tour — offers itself until this account completes
          or dismisses it; the terminal step needs the dock expanded */}
      <QuickstartTour expandTerminal={() => bottomRef.current?.expand()} />
      {/* second tour — Settings → Tutorials only, no auto-offer */}
      <RunbookTour />
      {/* analytics consent — gates posthog capture until the user picks */}
      </div>
    </div>
    </TourProvider>
  )
}
