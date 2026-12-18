/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState } from "react"
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FilePlus,
  FolderPlus,
  ListCollapse,
  RefreshCw,
  X,
} from "lucide-react"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { hasOsFiles } from "@/lib/fs-drop"
import { useExplorer, ROOT } from "@/stores/explorer"
import { useUi } from "@/stores/ui"
import { TreeNode, InlineEdit, ingestDrop, downloadPath } from "./tree-node"
import { ShareSpellDialog } from "./share-spell-dialog"
import { FolderPickerDialog } from "./folder-picker-dialog"
import { api } from "@/lib/api"
import { createAndOpen as createAndOpenShared, createAndOpenIn } from "@/lib/new-file"
import { toast } from "sonner"
import { ScrollText, NotebookPen, FolderOpen } from "lucide-react"
import type { WorkspaceFolder } from "@/lib/api"

function ToolButton({
  icon: Icon,
  label,
  onClick,
}: {
  icon: typeof FilePlus
  label: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          onClick={onClick}
          className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Icon className="h-3.5 w-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}

function collapseAll(ws: string) {
  useExplorer.setState((st) => ({
    expanded: new Set([...st.expanded].filter((k) => !k.startsWith(ws + " "))),
  }))
}

function WorkspaceSection({ folder }: { folder: WorkspaceFolder }) {
  const [open, setOpen] = useState(true)
  const [dropTarget, setDropTarget] = useState(false)
  const children = useExplorer((s) => s.dirs[folder.id]?.[ROOT])
  const showHidden = useExplorer((s) => s.showHidden)
  const creating = useExplorer((s) => s.creating)
  const s = useExplorer

  return (
    <div
      onDragOver={(e) => {
        // dropping on the section header/empty space lands at root —
        // either an internal move or an OS file/folder upload
        if (
          e.dataTransfer.types.includes("application/x-sorcery-file") ||
          hasOsFiles(e)
        ) {
          e.preventDefault()
          e.dataTransfer.dropEffect = hasOsFiles(e) ? "copy" : "move"
          setDropTarget(true)
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node))
          setDropTarget(false)
      }}
      onDrop={(e) => {
        setDropTarget(false)
        if (hasOsFiles(e)) {
          e.preventDefault()
          ingestDrop(folder.id, ROOT, e)
          return
        }
        try {
          const d = JSON.parse(
            e.dataTransfer.getData("application/x-sorcery-file")
          )
          // children with their own drop handled stopPropagation'd —
          // landing here means "drop on the workspace" → move to root
          if (d?.ws === folder.id && typeof d?.path === "string") {
            e.preventDefault()
            void s.getState().moveInto(folder.id, d.path, ROOT)
          }
        } catch { /* not our payload */ }
      }}
      className={cn(dropTarget && "bg-primary/5")}
    >
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className="group flex h-6 items-center gap-1 px-2">
        <button
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          <span
            className={cn(
              "truncate text-xs font-medium",
              folder.missing && "text-destructive line-through"
            )}
          >
            {folder.name}
          </span>
        </button>
        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
          <span data-tour="files-new-file" className="flex">
            <ToolButton
              icon={FilePlus}
              label="New File"
              onClick={() => {
                const t = s.getState().creationTarget(folder.id)
                s.getState().startCreate(t.ws, t.dir, "file")
              }}
            />
          </span>
          <ToolButton
            icon={FolderPlus}
            label="New Folder"
            onClick={() => {
              const t = s.getState().creationTarget(folder.id)
              s.getState().startCreate(t.ws, t.dir, "dir")
            }}
          />
          <ToolButton
            icon={RefreshCw}
            label="Refresh"
            onClick={() => void s.getState().refresh(folder.id, ROOT)}
          />
          <ToolButton
            icon={ListCollapse}
            label="Collapse All"
            onClick={() => collapseAll(folder.id)}
          />
          <ToolButton
            icon={showHidden ? Eye : EyeOff}
            label={showHidden ? "Hide Hidden Files" : "Show Hidden Files"}
            onClick={() => s.getState().toggleHidden()}
          />
          <ToolButton
            icon={X}
            label="Remove Folder"
            onClick={() => void s.getState().removeWorkspace(folder.id)}
          />
        </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-44" onCloseAutoFocus={(e) => e.preventDefault()}>
          <ContextMenuItem onClick={() => downloadPath(folder.id, ROOT)}>
            Download Workspace (.zip)
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {open && (
        <>
          {creating?.ws === folder.id && creating.dir === ROOT && (
            <div className="flex h-6 items-center pr-2 pl-8">
              <InlineEdit
                initial=""
                placeholder={creating.kind === "file" ? "filename" : "folder"}
                onCommit={(v) => void s.getState().commitCreate(v)}
                onCancel={() => s.getState().cancelEdit()}
              />
            </div>
          )}
          {children
            ?.filter((c) => showHidden || !c.name.startsWith("."))
            .map((c) => (
              <TreeNode key={c.rel} ws={folder.id} node={c} depth={1} />
            ))}
          {children?.filter((c) => showHidden || !c.name.startsWith("."))
            .length === 0 && (
            <div className="px-8 py-1 text-micro text-muted-foreground">empty</div>
          )}
        </>
      )}
    </div>
  )
}


/* Empty-explorer welcome — the actions a workspace-less user actually
 * has, in plain sight instead of buried in a right-click menu:
 * open a real project folder (with a picker, not a path textbox), or
 * start something new in their private workspace. Creating is the
 * recovery path: the default root is re-seeded server-side, the file
 * lands there, and the explorer is never empty again after it. */
/* create-and-open lives in lib/new-file — shared with the pane empty
 * state; FILE_KINDS below is the explorer's own row metadata */
const FILE_KINDS = [
  { ext: "runbook" as const, icon: ScrollText, title: "New runbook", hint: "a pipeline canvas — nodes, wires, runs" },
  { ext: "nbook" as const, icon: NotebookPen, title: "New notebook", hint: "a document with live cells" },
]

function WelcomeEmptyState({ onOpenFolder }: { onOpenFolder: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)

  const createAndOpen = async (ext: "runbook" | "nbook") => {
    if (busy) return
    setBusy(ext)
    try {
      /* init() is one-shot — the re-seeded folder would never enter
       * the store through it. the shared helper adopts it the same
       * way the picker's addWorkspace does */
      await createAndOpenShared(ext)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "couldn't create the file")
    } finally {
      setBusy(null)
    }
  }

  const rows = [
    {
      icon: FolderOpen,
      title: "Open project folder…",
      hint: "browse for a folder on this machine",
      onClick: onOpenFolder,
      key: "open",
    },
    {
      icon: ScrollText,
      title: "New runbook",
      hint: "a pipeline canvas — nodes, wires, runs",
      onClick: () => void createAndOpen("runbook"),
      key: "runbook",
    },
    {
      icon: NotebookPen,
      title: "New notebook",
      hint: "a document with live cells",
      onClick: () => void createAndOpen("nbook"),
      key: "nbook",
    },
  ]

  return (
    <div className="flex flex-col gap-0.5 px-3 py-4">
      <div className="px-1 pb-2 text-xs font-medium text-foreground/80">
        Get started
      </div>
      {rows.map((r) => (
        <button
          key={r.key}
          onClick={r.onClick}
          disabled={busy !== null}
          className="group flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent disabled:opacity-50"
        >
          <r.icon className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
          <span className="min-w-0">
            <span className="block truncate text-xs text-foreground">
              {busy === r.key ? "creating…" : r.title}
            </span>
            <span className="block truncate text-micro text-muted-foreground">
              {r.hint}
            </span>
          </span>
        </button>
      ))}
    </div>
  )
}

/* Under-tree quick creates — visible WITH a workspace open, because
 * creation intent shouldn't require remembering that New File wants
 * you to type the extension yourself. quiet on purpose: the tree is
 * the content here, these are footnotes */
function QuickCreateRows() {
  const [busy, setBusy] = useState<string | null>(null)
  const workspaces = useExplorer((s) => s.workspaces)
  if (!workspaces.length) return null

  const create = async (ext: "runbook" | "nbook") => {
    if (busy) return
    setBusy(ext)
    try {
      const t = useExplorer.getState().creationTarget(workspaces[0].id)
      await createAndOpenIn(t.ws, t.dir, ext)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "couldn't create the file")
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="mt-1 border-t border-border/60 px-3 pt-1.5 pb-2">
      {FILE_KINDS.map((k) => (
        <button
          key={k.ext}
          onClick={() => void create(k.ext)}
          disabled={busy !== null}
          className="group flex w-full items-center gap-2 rounded px-2 py-1 text-left text-micro text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <k.icon className="h-3 w-3 shrink-0 transition-colors group-hover:text-primary" />
          {busy === k.ext ? "creating…" : k.title}
        </button>
      ))}
    </div>
  )
}

export function FileExplorer() {
  const workspaces = useExplorer((s) => s.workspaces)
  const error = useExplorer((s) => s.error)
  const clipboard = useExplorer((s) => s.clipboard)
  const showHidden = useExplorer((s) => s.showHidden)
  const s = useExplorer
  const addingFolder = useUi((st) => st.addFolderInput)
  const setAddingFolder = useUi((st) => st.setAddFolderInput)
  const firstWs = workspaces[0]
  const contentRef = useRef<HTMLDivElement>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  /* open-project-folder: Electron has a real OS dialog via IPC.
   * In the browser we open real File Explorer AND the in-app picker
   * (with path paste) — backend-spawned BrowseForFolder hangs invisible
   * from the uvicorn worker, so we never call /pick-folder here. */
  const openProjectFolder = async () => {
    const bridge = (
      window as unknown as { sorceryDesktop?: { pickFolder?: () => Promise<string | null> } }
    ).sorceryDesktop?.pickFolder
    if (bridge) {
      try {
        const path = await bridge()
        if (path) {
          await useExplorer.getState().addWorkspace(path)
          const name = path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || path
          toast.success(`Opened ${name}`)
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "couldn't open folder")
      }
      return
    }
    void api.openExplorer().catch(() => {})
    setPickerOpen(true)
  }

  useEffect(() => {
    void useExplorer.getState().init()
  }, [])

  return (
    <TooltipProvider delayDuration={300}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className="flex h-full min-h-0 flex-col"
            onClick={(e) => {
              const el = e.target as HTMLElement
              if (
                el === contentRef.current ||
                el.dataset.slot === "scroll-area-viewport"
              )
                s.getState().clearSelection()
            }}
            onDoubleClick={(e) => {
              /* blank space only: the Radix wrapper is height:auto so
               * `min-h-full` can't fill it — empty space below the tree
               * is the VIEWPORT itself (or the content div's padding).
               * Rows/headers have their own dblclick targets. */
              if (!firstWs) return
              const el = e.target as HTMLElement
              if (
                el !== contentRef.current &&
                el.dataset.slot !== "scroll-area-viewport"
              )
                return
              const t = s.getState().creationTarget(firstWs.id)
              s.getState().startCreate(t.ws, t.dir, "file")
            }}
            onDragOver={(e) => {
              // empty space below the tree — rows/sections handle their
              // own drops (they preventDefault); this catches the rest
              if (firstWs && hasOsFiles(e)) {
                e.preventDefault()
                e.dataTransfer.dropEffect = "copy"
              }
            }}
            onDrop={(e) => {
              if (e.defaultPrevented || !firstWs || !hasOsFiles(e)) return
              e.preventDefault()
              ingestDrop(s.getState().selected?.ws ?? firstWs.id, ROOT, e)
            }}
          >
            <ScrollArea className="min-h-0 flex-1">
              <div ref={contentRef} className="min-h-full py-1">
                {workspaces.map((f) => (
                  <WorkspaceSection key={f.id} folder={f} />
                ))}
                <QuickCreateRows />
                {workspaces.length === 0 && (
                  <WelcomeEmptyState onOpenFolder={() => void openProjectFolder()} />
                )}
                {addingFolder && (
                  <div className="px-2 py-1">
                    <InlineEdit
                      initial=""
                      placeholder="/path/to/folder"
                      onCommit={(v) => {
                        setAddingFolder(false)
                        if (v.trim()) void s.getState().addWorkspace(v.trim())
                      }}
                      onCancel={() => setAddingFolder(false)}
                    />
                  </div>
                )}
              </div>
            </ScrollArea>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
          {firstWs && (
            <>
              <ContextMenuItem
                onClick={() => {
                  const t = s.getState().creationTarget(firstWs.id)
                  s.getState().startCreate(t.ws, t.dir, "file")
                }}
              >
                New File…
              </ContextMenuItem>
              <ContextMenuItem
                onClick={() => {
                  const t = s.getState().creationTarget(firstWs.id)
                  s.getState().startCreate(t.ws, t.dir, "dir")
                }}
              >
                New Folder…
              </ContextMenuItem>
              <ContextMenuItem
                disabled={
                  !clipboard ||
                  clipboard.ws !==
                    (s.getState().selected?.ws ?? firstWs.id)
                }
                onClick={() => {
                  const t = s.getState().creationTarget(firstWs.id)
                  void s.getState().paste(t.ws, t.dir)
                }}
              >
                Paste
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          )}
          <ContextMenuItem onClick={() => setAddingFolder(true)}>
            Add Folder to Workspace…
          </ContextMenuItem>
          {firstWs && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                onClick={() => void s.getState().refresh(firstWs.id, ROOT)}
              >
                Refresh
              </ContextMenuItem>
              <ContextMenuItem onClick={() => collapseAll(firstWs.id)}>
                Collapse All
              </ContextMenuItem>
              <ContextMenuItem
                onClick={() => s.getState().toggleHidden()}
              >
                {showHidden ? "Hide Hidden Files" : "Show Hidden Files"}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {error && (
        <button
          type="button"
          title="dismiss"
          onClick={() => s.getState().dismissError()}
          className="block w-full px-3 py-2 text-left text-micro text-destructive hover:bg-destructive/10"
        >
          {error}
        </button>
      )}
      <ShareSpellDialog />
      <FolderPickerDialog open={pickerOpen} onOpenChange={setPickerOpen} />
    </TooltipProvider>
  )
}
