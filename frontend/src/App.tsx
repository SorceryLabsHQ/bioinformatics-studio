/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { Atom, FileCode2, GitBranch, MessageSquare, SquareTerminal } from "lucide-react"
import { AppLayout } from "@/components/layout/app-layout"
import { LoginPage } from "@/components/auth/login-page"
import { TerminalView } from "@/components/terminal/terminal-view"
import { EditorErrorBoundary } from "@/components/editor/code/editor-error-boundary"
import { editorKindFor } from "@/lib/editor-kind"
import { standaloneWindow } from "@/lib/standalone"
import { fileTabId, subscribeFileSync, useWorkbench } from "@/lib/workbench"
import { useAuth } from "@/stores/auth"
import { resetUserStores } from "@/lib/user-scope"
import { hydrateAppearance, subscribeAppearanceSync } from "@/lib/appearance"
import { usePanes, type PaneTab } from "@/stores/panes"
import { syncNotifications } from "@/stores/notifications"
import { useChat } from "@/stores/chat"
import { ChatConversation } from "@/components/chat/chat-conversation"
import { UpdateBanner } from "@/components/update-banner"
import { TitleBar } from "@/components/title-bar"
import { initChat } from "@/lib/chat-init"
import { initStudioBridge } from "@/lib/studio-bridge"
import { handleImportParam } from "@/lib/deep-link"
import "@/components/editor/canvas/bridge" // registers canvas save handlers eagerly
import "@/components/editor/slides/bridge" // registers slides save handlers eagerly (standalone file windows too)
import { subscribeRunSync } from "@/components/editor/canvas/run"
import "@/components/editor/notebook/bridge" // registers notebook save handlers eagerly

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
const DocxView = lazy(() =>
  import("@/components/editor/media/docx-view").then((m) => ({ default: m.DocxView }))
)
const SpatialView = lazy(() =>
  import("@/components/editor/canvas/viewers/vitessce/spatial-view").then(
    (m) => ({ default: m.SpatialView })
  )
)
const TraceView = lazy(() =>
  import("@/components/editor/trace/trace-view").then((m) => ({ default: m.TraceView }))
)

const NGLViewer = lazy(() =>
  import("@/components/editor/canvas/viewers/ngl-viewer").then((m) => ({ default: m.NGLViewer }))
)

const HubWindow = lazy(() =>
  import("@/components/hub/hub-window").then((m) => ({ default: m.HubWindow }))
)

const CampaignView = lazy(() =>
  import("@/components/experiments/campaign-view").then((m) => ({ default: m.CampaignView }))
)

const editorFallback = (
  <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
    Loading editor…
  </div>
)

function WindowChrome({ icon, name }: { icon: ReactNode; name: string }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 [-webkit-app-region:drag]">
      {icon}
      <span className="text-xs text-muted-foreground">{name}</span>
    </div>
  )
}

/* Standalone terminal window — opened by a terminal tab's "Move to New
 * Window". The session id is the tab id, so this window reattaches to the
 * live backend pty (scrollback replay included). Closing the window kills
 * the shell, same semantics as closing the tab. */
function TerminalWindow({ sessionId, name }: { sessionId: string; name: string }) {
  useEffect(() => {
    document.title = `${name} — Sorcery Studio`
    const kill = () =>
      fetch(`/api/terminal/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        keepalive: true,
      }).catch(() => {})
    window.addEventListener("pagehide", kill)
    return () => window.removeEventListener("pagehide", kill)
  }, [sessionId, name])

  return (
    <div className="flex h-screen flex-col bg-background">
      <WindowChrome
        icon={<SquareTerminal className="h-3.5 w-3.5 text-muted-foreground" />}
        name={name}
      />
      <div className="min-h-0 flex-1">
        <TerminalView sessionId={sessionId} />
      </div>
    </div>
  )
}

/* Standalone file window — same "Move to New Window" flow for file tabs.
 * The buffer goes through the real workbench (openFile → readFile →
 * etag-guarded saves, conflict merge, dirty backups); only the pane
 * layout is inert in this window. */
function FileWindow({ ws, path, title }: { ws: string; path: string; title: string }) {
  const [opened, setOpened] = useState(false)
  const [failed, setFailed] = useState(false)
  const tabId = fileTabId(ws, path)
  // the live pane tab — dirty/deleted flags must track the real store or
  // the editor's clean-reload guard (!tab.dirty) stays armed forever and
  // a remote save can clobber a divergent local model
  const liveTab = usePanes((s) => {
    for (const p of Object.values(s.panes)) {
      const t = p.tabs.find((t) => t.id === tabId)
      if (t) return t
    }
    return undefined
  })
  const tab: PaneTab | null = opened && liveTab ? liveTab : null
  const kind = editorKindFor(path)

  // standalone windows get the same fs-event feed as the main workbench —
  // a save in ANY window reloads clean buffers here (and vice versa);
  // dirty text rides the BroadcastChannel instead
  useEffect(() => subscribeFileSync(), [])

  // run lifecycle events too — a runbook canvas in this window follows
  // casts/resets initiated anywhere (agent, main window)
  useEffect(() => subscribeRunSync(), [])

  useEffect(() => {
    document.title = `${title} — Sorcery Studio`
    let live = true
    useWorkbench
      .getState()
      .openFile(ws, path, { pinned: true })
      .then(() => {
        if (live) setOpened(true)
      })
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [ws, path, title])

  return (
    <div className="flex h-screen flex-col bg-background">
      <WindowChrome
        icon={<FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />}
        name={title}
      />
      <div className="min-h-0 flex-1">
        {failed ? (
          <div className="flex h-full items-center justify-center text-xs text-destructive">
            Couldn't open {path}
          </div>
        ) : tab ? (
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
                <DocxView tab={tab} />
              ) : kind === "spatial" ? (
                <SpatialView tab={tab} />
              ) : kind === "trace" ? (
                <TraceView tab={tab} />
              ) : (
                <CodeEditor tab={tab} />
              )}
            </Suspense>
          </EditorErrorBoundary>
        ) : (
          editorFallback
        )}
      </div>
    </div>
  )
}

/* Standalone campaign window — a campaign tab's "Move to New Window".
 * CampaignView re-polls the backend itself, so the detached page stays
 * live (an active campaign keeps ticking in its own window). */
function CampaignWindow({ campaignId, name }: { campaignId: string; name: string }) {
  useEffect(() => {
    document.title = `${name} — Sorcery Studio`
  }, [name])
  return (
    <div className="flex h-screen flex-col bg-background">
      <WindowChrome
        icon={<GitBranch className="h-3.5 w-3.5 text-muted-foreground" />}
        name={name}
      />
      <div className="min-h-0 flex-1">
        <Suspense fallback={editorFallback}>
          <CampaignView campaignId={campaignId} />
        </Suspense>
      </div>
    </div>
  )
}

/* Standalone NGL window — opened by a viewer node's "Open in New Window".
 * The node's whole output spec is stashed in localStorage under ?ngl-window
 * (same-origin windows share it; auth rides the shared token) and rendered
 * with the same NGLViewer component, so the toolbar, panels and layout are
 * exactly the node's — just bigger. */
function NglWindow({ stashKey, title }: { stashKey: string; title: string }) {
  const [stash] = useState<{ spec: Record<string, unknown>; ws?: string; viewerId?: string } | null>(() => {
    try {
      const raw = localStorage.getItem(stashKey)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  })
  useEffect(() => {
    document.title = `${title} — Sorcery Studio`
    localStorage.removeItem(stashKey)
  }, [stashKey, title])
  return (
    <div className="flex h-screen flex-col bg-background">
      <WindowChrome
        icon={<Atom className="h-3.5 w-3.5 text-muted-foreground" />}
        name={title}
      />
      <div className="min-h-0 flex-1 p-2">
        {stash ? (
          <Suspense fallback={editorFallback}>
            <NGLViewer
              spec={stash.spec as never}
              ws={stash.ws}
              height="100%"
              className="h-full w-full"
              title={title}
              /* the pop-out keeps its origin id (ngl:<tab>:<node> for a
               * canvas node) — an agent targets the same surface id in
               * whichever window the viewer lives in */
              viewerId={stash.viewerId ?? "window"}
            />
          </Suspense>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            No structure spec found — reopen the viewer from the canvas node.
          </div>
        )}
      </div>
    </div>
  )
}

/* Standalone chat window — a tab's "Open in New Window". The session
 * is server-side: this window just activates it and renders the same
 * conversation surface as the panel — ws broadcast keeps both live. */
function ChatWindow({ sessionId }: { sessionId: string }) {
  const [ready, setReady] = useState(false)
  const chat = useChat((s) => s.chats[sessionId])
  useEffect(() => {
    let live = true
    initChat()
      .then(() => {
        if (live) return useChat.getState().activate(sessionId)
      })
      .then(() => live && setReady(true))
    return () => {
      live = false
    }
  }, [sessionId])
  useEffect(() => {
    document.title = `${chat?.session.title || "Chat"} — Sorcery Studio`
  }, [chat?.session.title])

  return (
    <div className="flex h-screen flex-col bg-background">
      <WindowChrome
        icon={
          <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" />
        }
        name={chat?.session.title || "Chat"}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        {!ready ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Loading chat…
          </div>
        ) : chat ? (
          <ChatConversation chat={chat} />
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            This chat no longer exists — it may have been deleted in
            another window.
          </div>
        )}
      </div>
    </div>
  )
}

export default function App() {
  const status = useAuth((s) => s.status)
  const check = useAuth((s) => s.check)
  const user = useAuth((s) => s.user)

  useEffect(() => {
    /* anon needs check() too — it's what fetches /api/auth/mode
     * (edition/desktop/guestEnabled). Without it the login page's
     * mode-gated surfaces (guest button) never activate. */
    if (status === "loading" || status === "anon") void check()
  }, [status, check])

  // never let the browser navigate to a dropped OS file — without a
  // handler Chrome opens it (file:// JSON in the tab) and the app loses
  // its state. Real drop targets preventDefault on their own; this is
  // the fallback for everything else.
  useEffect(() => {
    const deny = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault()
    }
    window.addEventListener("dragover", deny)
    window.addEventListener("drop", deny)
    return () => {
      window.removeEventListener("dragover", deny)
      window.removeEventListener("drop", deny)
    }
  }, [])

  // user switched (or signed out and back as someone else) — wipe all
  // user-shaped in-memory state before the remount rehydrates it
  const prevUser = useRef<string | null>(null)
  useEffect(() => {
    if (prevUser.current !== null && prevUser.current !== (user?.id ?? null))
      resetUserStores()
    prevUser.current = user?.id ?? null
  }, [user?.id])

  // appearance sync — every window (main + standalone) pulls the user's
  // backend settings once authed (backend wins over stale localStorage)
  // then listens for settings.changed pushes + storage events
  useEffect(() => {
    if (status !== "authed") return
    void hydrateAppearance()
    return subscribeAppearanceSync()
  }, [status, user?.id])

  // studio_command bridge — every authed window answers the agent's
  // chrome/viewer commands (first reply wins; losers' POSTs 404)
  useEffect(() => {
    if (status !== "authed") return
    return initStudioBridge()
  }, [status])

  // sorcery://import deep link — the shell navigates to /?import=<url>;
  // fetch the runbook, write it into the first workspace, open it
  useEffect(() => {
    if (status !== "authed") return
    void handleImportParam()
  }, [status])

  // notification feed — REST pull + ws merge, in every window so the
  // bell badge stays right even in detached ones
  useEffect(() => {
    if (status !== "authed") return
    return syncNotifications()
  }, [status, user?.id])

  if (status === "loading")
    return (
      <div className="flex h-screen flex-col bg-background">
        <TitleBar />
        <div className="flex min-h-0 flex-1 items-center justify-center" />
      </div>
    )
  if (status === "anon")
    return (
      <div className="flex h-screen flex-col">
        <TitleBar />
        <div className="min-h-0 flex-1"><LoginPage /></div>
      </div>
    )

  // standalone sub-window? (?terminal-window / ?file-ws+file-path —
  // "Move to New Window" from a tab's context menu)
  if (standaloneWindow?.kind === "terminal")
    return (
      <TerminalWindow
        sessionId={standaloneWindow.sessionId}
        name={standaloneWindow.name}
      />
    )
  if (standaloneWindow?.kind === "chat")
    return <ChatWindow sessionId={standaloneWindow.sessionId} />
  if (standaloneWindow?.kind === "ngl")
    return (
      <NglWindow stashKey={standaloneWindow.key} title={standaloneWindow.title} />
    )
  if (standaloneWindow?.kind === "file")
    return (
      <FileWindow
        ws={standaloneWindow.ws}
        path={standaloneWindow.path}
        title={standaloneWindow.title}
      />
    )
  if (standaloneWindow?.kind === "campaign")
    return (
      <CampaignWindow
        campaignId={standaloneWindow.campaignId}
        name={standaloneWindow.name}
      />
    )
  if (standaloneWindow?.kind === "hub")
    return (
      <Suspense fallback={editorFallback}>
        <HubWindow />
      </Suspense>
    )

  // remount the whole workbench on user switch — tabs, layout, explorer
  // and panels all reload against the new user's backend scope
  return (
    <>
      <AppLayout key={user?.id} />
      {/* desktop auto-update — no-op outside the Electron bridge */}
      <UpdateBanner />
    </>
  )
}
