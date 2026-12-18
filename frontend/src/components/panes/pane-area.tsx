/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { ComponentType } from "react"
import { NotebookPen, ScrollText, Sparkles, SquareTerminal } from "lucide-react"
import { toast } from "sonner"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import { usePanes, dockTabFor, type AreaId, type PaneNode } from "@/stores/panes"
import { CHAT_SESSION_MIME, DOCK_MIME } from "@/lib/rail-items"
import { useChat } from "@/stores/chat"
import { api } from "@/lib/api"
import { BLogoIcon } from "@/components/b-logo-icon"
import { PaneView } from "@/components/panes/pane-view"
import { WorkflowSearch } from "@/components/panes/workflow-search"

function NodeView({ area, node }: { area: AreaId; node: PaneNode }) {
  if (node.t === "leaf") return <PaneView area={area} paneId={node.pane} />
  const horizontal = node.dir === "row"
  return (
    <ResizablePanelGroup
      orientation={horizontal ? "horizontal" : "vertical"}
      className="h-full"
    >
      <ResizablePanel defaultSize={50} minSize={10} className="min-h-0 min-w-0">
        <NodeView area={area} node={node.children[0]} />
      </ResizablePanel>
      <ResizableHandle withHandle />
      <ResizablePanel defaultSize={50} minSize={10} className="min-h-0 min-w-0">
        <NodeView area={area} node={node.children[1]} />
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}

const FILE_DRAG = "application/x-sorcery-file"

/** First-run card on the empty editor area — write `untitled[‑N].<ext>`
 *  into the first workspace folder ("" parses as a fresh doc for both
 *  .runbook and .nbk), then open it pinned here. Mirrors the chat's
 *  StarterPrompts so the two empty states read as one design. */
async function createDoc(area: AreaId, ext: "runbook" | "nbk") {
  try {
    const folders = (await api.workspaces()).filter((f) => !f.missing)
    if (!folders.length) {
      toast.error("No workspace folder — add one in the Explorer first")
      return
    }
    const ws = folders[0].id
    const taken = new Set(
      (await api.listDir(ws)).map((f) => f.name.toLowerCase())
    )
    let name = `untitled.${ext}`
    for (let i = 2; taken.has(name); i++) name = `untitled-${i}.${ext}`
    await api.writeFile(ws, name, "")
    void import("@/stores/explorer").then((m) =>
      m.useExplorer.getState().refresh(ws, m.ROOT).catch(() => {})
    )
    void import("@/lib/workbench").then((m) =>
      m.useWorkbench.getState().openFile(ws, name, { pinned: true, area })
    )
  } catch (e) {
    toast.error(
      `Couldn't create the file: ${e instanceof Error ? e.message : e}`
    )
  }
}

function LandingCard({
  icon: Icon,
  text,
  onClick,
}: {
  icon: ComponentType<{ className?: string }>
  text: string
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:bg-accent/60 hover:text-foreground"
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      {text}
    </button>
  )
}

function EmptyArea({ area }: { area: AreaId }) {
  const drag = usePanes((s) => s.drag)
  const newTab = usePanes((s) => s.newTab)
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground"
      onDragOver={(e) => {
        const fileDrag = e.dataTransfer.types.includes(FILE_DRAG)
        const dockDrag = e.dataTransfer.types.includes(DOCK_MIME)
        if (!fileDrag && !dockDrag && !usePanes.getState().drag) return
        e.preventDefault()
        e.dataTransfer.dropEffect = fileDrag || dockDrag ? "copy" : "move"
      }}
      onDrop={(e) => {
        e.preventDefault()
        const file = e.dataTransfer.getData(FILE_DRAG)
        const dockId = e.dataTransfer.getData(DOCK_MIME)
        if (dockId) {
          const chatDrag = e.dataTransfer.getData(CHAT_SESSION_MIME)
          const session = chatDrag
            ? (JSON.parse(chatDrag) as { id: string; title?: string })
            : undefined
          const tab = dockTabFor(dockId, session)
          if (tab) usePanes.getState().openTab(area, tab)
          // chip drop is a MOVE — archive it off the chat strip (the
          // docked tab keeps rendering the loaded session)
          if (session?.id) void useChat.getState().closeChat(session.id)
          return
        }
        if (file) {
          const { ws, path, dir } = JSON.parse(file) as {
            ws: string; path: string; dir?: boolean
          }
          // folders are canvas-drop only — nothing to open in a tab
          if (dir) return
          void import("@/lib/workbench").then((m) =>
            m.useWorkbench.getState().openFile(ws, path, { pinned: true, area })
          )
          return
        }
        usePanes.getState().dropOnEmpty(area)
      }}
    >
      {area === "editor" && !drag ? (
        <>
          <BLogoIcon className="h-5 w-5" />
          <span>Create something new, or drop a tab here</span>
          <div className="flex flex-wrap items-start justify-center gap-6">
          <div className="flex w-56 flex-col gap-1.5">
            <LandingCard
              icon={ScrollText}
              text="New runbook"
              onClick={() => void createDoc(area, "runbook")}
            />
            <LandingCard
              icon={NotebookPen}
              text="New notebook"
              onClick={() => void createDoc(area, "nbk")}
            />
            <LandingCard
              icon={Sparkles}
              text="New chat"
              onClick={() => {
                const tab = dockTabFor("chat")
                if (tab) usePanes.getState().openTab(area, tab)
              }}
            />
          </div>
          {/* hairline between the create column and the catalog — only
              when they're actually side by side; wrapped narrow layouts
              would strand a vertical strip mid-air */}
          <div className="hidden w-px self-stretch bg-border/60 min-[880px]:block" />
          <WorkflowSearch />
          </div>
        </>
      ) : (
        <>
          {area === "bottom" && (
            <button
              onClick={() => newTab(area)}
              className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 transition-colors hover:bg-accent hover:text-foreground"
            >
              <SquareTerminal className="h-3.5 w-3.5" />
              New terminal
            </button>
          )}
          {drag
            ? "Drop to open here"
            : area === "bottom"
              ? "or drag a tab here"
              : "Drop a tab here"}
        </>
      )}
    </div>
  )
}

/** A dockable region — editor area and bottom area share this: a binary
 *  split tree of panes with tab bars, resizable via sashes. */
export function PaneArea({ area }: { area: AreaId }) {
  const node = usePanes((s) => s.areas[area])
  if (!node) return <EmptyArea area={area} />
  return <NodeView area={area} node={node} />
}
