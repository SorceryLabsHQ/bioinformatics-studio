/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState, lazy, Suspense } from "react"
import { NotebookPen, ScrollText, FileText, Presentation } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { createAndOpen, type CreatableExt } from "@/lib/new-file"
import { usePanes, type AreaId, type DropZone, type PaneTab } from "@/stores/panes"
import { CHAT_SESSION_MIME, DOCK_MIME } from "@/lib/rail-items"
import { useChat } from "@/stores/chat"
import { initChat } from "@/lib/chat-init"
import { WorkflowSearch } from "@/components/panes/workflow-search"
import { ChatPanel } from "@/components/chat/chat-panel"
import { ChatConversation } from "@/components/chat/chat-conversation"
import { TabBar } from "@/components/panes/tab-bar"
import { DiffView } from "@/components/editor/diff/diff-view"
import { EditorErrorBoundary } from "@/components/editor/code/editor-error-boundary"
import { TerminalView } from "@/components/terminal/terminal-view"
import { editorKindFor } from "@/lib/editor-kind"
import "@/components/editor/canvas/bridge" // registers canvas save handlers eagerly
import "@/components/editor/notebook/bridge" // registers notebook save handlers eagerly
import "@/components/editor/slides/bridge" // registers slides save handlers eagerly
import "@/components/editor/docs/bridge" // registers docx save handlers eagerly

// monaco is ~1.2MB, xyflow is ~0.4MB — both split out; each loads on
// first tab of its kind
const CodeEditor = lazy(() =>
  import("@/components/editor/code/code-editor").then((m) => ({ default: m.CodeEditor }))
)
const CanvasEditor = lazy(() =>
  import("@/components/editor/canvas/canvas-editor").then((m) => ({ default: m.CanvasEditor }))
)
const MediaView = lazy(() =>
  import("@/components/editor/media/media-view").then((m) => ({ default: m.MediaView }))
)
const TableView = lazy(() =>
  import("@/components/editor/media/table-view").then((m) => ({ default: m.TableView }))
)
const NotebookEditor = lazy(() =>
  import("@/components/editor/notebook/NotebookEditor").then((m) => ({ default: m.default }))
)
const SlidesView = lazy(() =>
  import("@/components/editor/slides").then((m) => ({ default: m.SlidesView }))
)
const PdfView = lazy(() =>
  import("@/components/editor/media/pdf-view").then((m) => ({ default: m.PdfView }))
)
const SpatialView = lazy(() =>
  import("@/components/editor/canvas/viewers/vitessce/spatial-view").then((m) => ({ default: m.SpatialView }))
)
const DocxEditor = lazy(() =>
  import("@/components/editor/docs").then((m) => ({ default: m.DocxEditor }))
)
const TraceView = lazy(() =>
  import("@/components/editor/trace/trace-view").then((m) => ({ default: m.TraceView }))
)
const CampaignView = lazy(() =>
  import("@/components/experiments/campaign-view").then((m) => ({ default: m.CampaignView }))
)

const KnowledgeGraphTab = lazy(() =>
  import("@/components/experiments/knowledge-graph-tab").then((m) => ({
    default: m.KnowledgeGraphTab,
  }))
)
/* A chat tab — a tab WITHOUT sessionId is the whole chat surface
 * docked from the rail icon (its own session strip included); one
 * dragged out of the chat tab strip pins to that single conversation,
 * so two sessions can sit in panes side by side. */
function ChatDock({ tab }: { tab: PaneTab }) {
  const chat = useChat((s) =>
    tab.sessionId ? s.chats[tab.sessionId] : undefined
  )
  useEffect(() => {
    // a docked tab may be the ONLY ChatPanel mount (rail item never
    // opened) — the session map still needs its initial load
    if (tab.sessionId) void initChat()
  }, [tab.sessionId])
  useEffect(() => {
    // transcript fetch without touching the strip's `active` —
    // activate() would focus the rail's copy and re-duplicate the view
    if (tab.sessionId && chat && !chat.loaded)
      void useChat.getState().loadChat(tab.sessionId)
  }, [tab.sessionId, chat])
  if (!tab.sessionId) return <ChatPanel />
  if (!chat)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Chat unavailable
      </div>
    )
  /* the same chrome ChatPanel's root gives the side panel — the
   * conversation is a bare fragment: without this flex-column,
   * full-height parent its list/composer collapse to content height */
  return (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <ChatConversation chat={chat} />
    </div>
  )
}

const editorFallback = (
  <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
    Loading editor…
  </div>
)

const FILE_DRAG = "application/x-sorcery-file"

/* Drop-zone math from VS Code's editorDropTarget: an inset dead zone
 * (10% margin) merges into the pane; the outer ring splits — left and
 * right thirds own their full height, the middle column splits
 * up/down by half. */
function zoneAt(x: number, y: number, w: number, h: number): DropZone {
  const ex = w * 0.1
  const ey = h * 0.1
  if (x > ex && x < w - ex && y > ey && y < h - ey) return "center"
  if (x < w / 3) return "left"
  if (x > (w * 2) / 3) return "right"
  return y < h / 2 ? "up" : "down"
}

const ZONE_STYLE: Record<DropZone, string> = {
  left: "inset-y-0 left-0 w-1/2",
  right: "inset-y-0 right-0 w-1/2",
  up: "inset-x-0 top-0 h-1/2",
  down: "inset-x-0 bottom-0 h-1/2",
  center: "inset-0",
}

/* empty pane — instead of a dead "No tab selected" end-cap, offer the
 * creates a scientist actually wants here (same untitled-dedupe path
 * the explorer's welcome/quick-create rows use) */
const EMPTY_KINDS: {
  ext: CreatableExt
  icon: typeof ScrollText
  title: string
  hint: string
}[] = [
  { ext: "runbook", icon: ScrollText, title: "New runbook", hint: "a pipeline canvas — nodes, wires, runs" },
  { ext: "nbook", icon: NotebookPen, title: "New notebook", hint: "a document with live cells" },
  { ext: "slides", icon: Presentation, title: "New slides", hint: "a presentation deck" },
  { ext: "txt", icon: FileText, title: "New file", hint: "a plain text file" },
]

function EmptyPane() {
  const [busy, setBusy] = useState<CreatableExt | null>(null)
  const create = async (ext: CreatableExt) => {
    if (busy) return
    setBusy(ext)
    try {
      await createAndOpen(ext)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "couldn't create the file")
    } finally {
      setBusy(null)
    }
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 px-6">
      <div className="pb-2 text-xs font-medium text-muted-foreground">
        No tab selected
      </div>
      <div className="flex flex-wrap items-start justify-center gap-6">
        <div className="flex w-56 flex-col gap-0.5">
        {EMPTY_KINDS.map((k) => (
          <button
            key={k.ext}
            onClick={() => void create(k.ext)}
            disabled={busy !== null}
            className="group flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent disabled:opacity-50"
          >
            <k.icon className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
            <span className="min-w-0">
              <span className="block truncate text-xs text-foreground">
                {busy === k.ext ? "creating…" : k.title}
              </span>
              <span className="block truncate text-micro text-muted-foreground">
                {k.hint}
              </span>
            </span>
          </button>
        ))}
        </div>
        {/* hairline between the create column and the catalog — only
            when they're actually side by side; wrapped narrow layouts
            would strand a vertical strip mid-air */}
        <div className="hidden w-px self-stretch bg-border/60 min-[880px]:block" />
        <WorkflowSearch />
      </div>
    </div>
  )
}

function TabContent({ tab }: { tab: PaneTab | undefined }) {
  if (!tab) return <EmptyPane />
  if (tab.kind === "chat") return <ChatDock tab={tab} />
  if (tab.kind === "diff")
    return (
      <EditorErrorBoundary>
        <DiffView tab={tab} />
      </EditorErrorBoundary>
    )
  if (tab.kind === "terminal") return <TerminalView sessionId={tab.id} />
  if (tab.kind === "campaign")
    return (
      <EditorErrorBoundary>
        <Suspense fallback={editorFallback}>
          <CampaignView campaignId={tab.campaignId ?? ""} />
        </Suspense>
      </EditorErrorBoundary>
    )
  if (tab.kind === "graph")
    return (
      <EditorErrorBoundary>
        <Suspense fallback={editorFallback}>
          <KnowledgeGraphTab graphId={tab.graphId ?? "main"} />
        </Suspense>
      </EditorErrorBoundary>
    )
  const kind = editorKindFor(tab.path)
  return (
    <EditorErrorBoundary>
      <Suspense fallback={editorFallback}>
        {kind === "canvas" ? (
          <CanvasEditor tab={tab} />
        ) : kind === "media" ? (
          <MediaView tab={tab} />
        ) : kind === "table" ? (
          <TableView tab={tab} />
        ) : kind === "notebook" ? (
          <NotebookEditor tab={tab} />
        ) : kind === "slides" ? (
          <SlidesView tab={tab} />
        ) : kind === "pdf" ? (
          <PdfView tab={tab} />
        ) : kind === "docx" ? (
          <DocxEditor tab={tab} />
        ) : kind === "trace" ? (
          <TraceView tab={tab} />
        ) : kind === "spatial" ? (
          <SpatialView tab={tab} />
        ) : (
          <CodeEditor tab={tab} />
        )}
      </Suspense>
    </EditorErrorBoundary>
  )
}

export function PaneView({ area, paneId }: { area: AreaId; paneId: string }) {
  const pane = usePanes((s) => s.panes[paneId])
  const [zone, setZone] = useState<DropZone | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  /* a child editor can own the drop (canvas, slides stage) and stop
   * propagation — then this pane's onDrop never runs and the zone
   * backdrop would stick. dragend/drop fire globally regardless of
   * the landing spot, so clearing here covers every case. */
  useEffect(() => {
    const clear = () => setZone(null)
    window.addEventListener("dragend", clear)
    window.addEventListener("drop", clear)
    return () => {
      window.removeEventListener("dragend", clear)
      window.removeEventListener("drop", clear)
    }
  }, [])

  if (!pane) return null
  const active = pane.tabs.find((t) => t.id === pane.active)

  return (
    <div
      ref={ref}
      className="relative flex h-full min-h-0 flex-col bg-background"
      onMouseDown={() => usePanes.getState().focusPane(area, paneId)}
      onDragOver={(e) => {
        const fileDrag = e.dataTransfer.types.includes(FILE_DRAG)
        const dockDrag = e.dataTransfer.types.includes(DOCK_MIME)
        if (!fileDrag && !dockDrag && !usePanes.getState().drag) return
        // a file dragged over a runbook canvas is headed for a String
        // node — the canvas owns the drop (it preventDefaults itself);
        // split-zone chrome must not show, and a zone set before the
        // pointer reached the canvas clears here
        if (
          fileDrag &&
          (e.target as HTMLElement).closest?.(".react-flow")
        ) {
          setZone(null)
          return
        }
        e.preventDefault()
        e.dataTransfer.dropEffect = fileDrag || dockDrag ? "copy" : "move"
        const r = ref.current!.getBoundingClientRect()
        setZone(zoneAt(e.clientX - r.left, e.clientY - r.top, r.width, r.height))
      }}
      onDragLeave={(e) => {
        if (!ref.current!.contains(e.relatedTarget as Node)) setZone(null)
      }}
      onDrop={(e) => {
        e.preventDefault()
        const file = e.dataTransfer.getData(FILE_DRAG)
        const dockId = e.dataTransfer.getData(DOCK_MIME)
        const chatDrag = e.dataTransfer.getData(CHAT_SESSION_MIME)
        const s = usePanes.getState()
        if (dockId) {
          const session = chatDrag
            ? (JSON.parse(chatDrag) as { id: string; title?: string })
            : undefined
          s.dropDockItem(area, paneId, zone ?? "center", dockId, session)
          /* a chip drop is a MOVE — archive the session off the chat
           * strip; the pane tab keeps rendering it (chats[id] stays
           * loaded, closing the tab restores it via openChat) */
          if (session?.id) void useChat.getState().closeChat(session.id)
        } else if (file) {
          const { ws, path, title, dir } = JSON.parse(file) as {
            ws: string; path: string; title: string; dir?: boolean
          }
          // folders drag for the canvas drop (String node) — there's no
          // tab to open for a directory
          if (!dir) {
            s.dropFile(area, paneId, zone ?? "center", { ws, path, title })
            void import("@/lib/workbench").then((m) =>
              m.useWorkbench.getState().openFile(ws, path, { pinned: true })
            )
          }
        } else if (s.drag) {
          s.dropTab(area, paneId, zone ?? "center")
        }
        s.endDrag()
        setZone(null)
      }}
    >
      <TabBar area={area} pane={pane} />
      <div className="min-h-0 flex-1">
        <TabContent tab={active} />
      </div>
      {zone && (
        <div
          className={cn(
            "pointer-events-none absolute z-10 bg-primary/15 ring-1 ring-primary/40 ring-inset",
            ZONE_STYLE[zone]
          )}
        />
      )}
    </div>
  )
}
