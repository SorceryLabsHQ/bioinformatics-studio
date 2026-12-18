/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState } from "react"
import { ChevronDown, ChevronRight, Folder, FolderOpen, Share2 } from "lucide-react"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Input } from "@/components/ui/input"
import { cn, copyText } from "@/lib/utils"
import { toast } from "sonner"
import { api, type GitFileStatus } from "@/lib/api"
import { collectDroppedFiles, hasOsFiles, snapshotDroppedEntries } from "@/lib/fs-drop"
import { useTransfers } from "@/stores/transfers"
import {
  absPath,
  parentDir,
  useExplorer,
  type ExplorerNode,
} from "@/stores/explorer"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { editorKindFor } from "@/lib/editor-kind"
import { useAuth } from "@/stores/auth"
import { fileIcon, fileTone } from "./file-icons"

const key = (ws: string, path: string) => `${ws} ${path}`

/** git decoration palette — VS Code-ish: amber modified, green
 *  untracked, red conflicts; ignored rows dim instead of coloring */
const GIT_TONE: Record<GitFileStatus, string> = {
  modified: "text-amber-500 dark:text-amber-400",
  untracked: "text-emerald-600 dark:text-emerald-400",
  conflicted: "text-destructive",
  ignored: "",
}
const GIT_LETTER: Record<GitFileStatus, string> = {
  modified: "M",
  untracked: "U",
  conflicted: "C",
  ignored: "",
}

/** Browser-level download — the URL carries the session token, so a
 *  plain anchor click is enough. Dirs come back as a streamed .zip. */
export function downloadPath(ws: string, rel: string) {
  const a = document.createElement("a")
  a.href = api.downloadUrl(ws, rel)
  a.download = ""
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/** OS drop → upload into `dir` (workspace-relative). Entries are
 *  snapshotted synchronously — the dataTransfer list dies with the
 *  event — then walked/uploaded async. */
export function ingestDrop(ws: string, dir: string, e: React.DragEvent) {
  const entries = snapshotDroppedEntries(e.dataTransfer)
  if (!entries.length) return
  void collectDroppedFiles(entries).then((files) =>
    useTransfers.getState().uploadDropped(ws, dir, files)
  )
}

export function InlineEdit({
  initial,
  placeholder,
  onCommit,
  onCancel,
}: {
  initial: string
  placeholder?: string
  onCommit: (v: string) => void
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    // rAF: Radix menus restore focus to their trigger on close —
    // focusing after the current frame lands the input focus last.
    const id = requestAnimationFrame(() => {
      ref.current?.focus()
      ref.current?.select()
    })
    return () => cancelAnimationFrame(id)
  }, [])
  return (
    <Input
      ref={ref}
      value={value}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onBlur={onCancel}
      onKeyDown={(e) => {
        if (e.key === "Enter") onCommit(value)
        if (e.key === "Escape") onCancel()
      }}
      className="h-6 px-1 py-0 text-xs"
      onClick={(e) => e.stopPropagation()}
    />
  )
}

/** drag payload shared with the canvas pane drop zones */
const FILE_DRAG_MIME = "application/x-sorcery-file"

interface FileDragData {
  ws: string
  path: string
  title: string
  dir: boolean
  abs?: string
}

function readDrag(e: React.DragEvent): FileDragData | null {
  try {
    const d = JSON.parse(e.dataTransfer.getData(FILE_DRAG_MIME))
    return typeof d?.path === "string" && typeof d?.ws === "string" ? d : null
  } catch {
    return null
  }
}

function NodeMenu({
  ws,
  rel,
  isDir,
  children,
}: {
  ws: string
  rel: string
  isDir: boolean
  children: React.ReactNode
}) {
  const s = useExplorer
  const pasteDir = isDir ? rel : parentDir(rel)
  /* clipboard ops are single-workspace — the menu states that instead
   * of offering a Paste that misplaces the file */
  const clipboard = useExplorer((st) => st.clipboard)
  const pasteOk = clipboard !== null && clipboard.ws === ws
  const inSelection = useExplorer((st) => st.selection.has(key(ws, rel)))
  const selSize = useExplorer((st) => st.selection.size)
  /* .runbook/.nbk/.nbook can ship to Labs as spells — only meaningful
   * when this deployment has a Sorcery account tier */
  const firebaseEnabled = useAuth((st) => st.firebaseEnabled)
  const shareable =
    !isDir &&
    (editorKindFor(rel) === "canvas" || editorKindFor(rel) === "notebook")
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-44" onCloseAutoFocus={(e) => e.preventDefault()}>
        {isDir && (
          <>
            <ContextMenuItem onClick={() => s.getState().startCreate(ws, rel, "file")}>
              New File
            </ContextMenuItem>
            <ContextMenuItem onClick={() => s.getState().startCreate(ws, rel, "dir")}>
              New Folder
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem onClick={() => s.getState().startRename(ws, rel)}>
          Rename
        </ContextMenuItem>
        <ContextMenuItem onClick={() => s.getState().copy(ws, rel)}>Copy</ContextMenuItem>
        <ContextMenuItem onClick={() => s.getState().copy(ws, rel, true)}>Cut</ContextMenuItem>
        <ContextMenuItem
          disabled={!pasteOk}
          title={clipboard && !pasteOk ? "paste works within one workspace folder" : undefined}
          onClick={() => void s.getState().paste(ws, pasteDir)}
        >
          Paste
        </ContextMenuItem>
        <ContextMenuItem
          onClick={() => {
            const dir = parentDir(rel)
            const base = rel.slice(dir ? dir.length + 1 : 0)
            /* files keep their extension; dirs/folders copy whole */
            const dot = !isDir && base.includes(".") ? base.lastIndexOf(".") : -1
            const stem = dot > 0 ? base.slice(0, dot) : base
            const ext = dot > 0 ? base.slice(dot) : ""
            const prefix = dir ? dir + "/" : ""
            void (async () => {
              for (let i = 1; i <= 50; i++) {
                const dst = `${prefix}${stem} copy${i > 1 ? ` ${i}` : ""}${ext}`
                try {
                  await api.copyPath(ws, rel, dst)
                  void s.getState().refresh(ws, dir)
                  return
                } catch (e) {
                  const msg = e instanceof Error ? e.message : String(e)
                  if (!/exist|conflict|409/i.test(msg) || i === 50) {
                    toast.error(`Duplicate failed: ${msg}`)
                    return
                  }
                }
              }
            })()
          }}
        >
          Duplicate
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => downloadPath(ws, rel)}>
          Download
        </ContextMenuItem>
        {shareable && firebaseEnabled && (
          <ContextMenuItem
            className="bg-primary/10 font-medium text-primary focus:bg-primary/20 focus:text-primary"
            onClick={() => s.getState().startShare(ws, rel)}
          >
            <Share2 className="h-3.5 w-3.5" />
            {editorKindFor(rel) === "canvas"
              ? "Share runbook…"
              : "Share notebook…"}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => void copyText(absPath(ws, rel))}>
          Copy Path
        </ContextMenuItem>
        <ContextMenuItem onClick={() => void copyText(rel)}>
          Copy Relative Path
        </ContextMenuItem>
        <ContextMenuSeparator />
        {inSelection && selSize > 1 ? (
          <ContextMenuItem
            className="text-destructive focus:text-destructive"
            onClick={() => {
              const st = s.getState()
              const paths = [...st.selection]
                .filter((k) => k.startsWith(ws + " "))
                .map((k) => k.slice(ws.length + 1))
              void st.removeMany(ws, paths)
            }}
          >
            Delete {selSize} items
          </ContextMenuItem>
        ) : (
          <ContextMenuItem
            className="text-destructive focus:text-destructive"
            onClick={() => void s.getState().remove(ws, rel)}
          >
            Delete
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function TreeNode({
  ws,
  node,
  depth,
}: {
  ws: string
  node: ExplorerNode
  depth: number
}) {
  const expanded = useExplorer((s) => s.expanded.has(key(ws, node.rel)))
  const children = useExplorer((s) => s.dirs[ws]?.[node.rel])
  const selected = useExplorer(
    (s) =>
      s.selection.has(key(ws, node.rel)) ||
      (s.selected?.ws === ws && s.selected.path === node.rel)
  )
  const renaming = useExplorer(
    (s) => s.renaming?.ws === ws && s.renaming.path === node.rel
  )
  const creating = useExplorer((s) => s.creating)
  const showHidden = useExplorer((s) => s.showHidden)
  /* git mark for this row: direct hit, or for dirs the strongest
   * status found anywhere beneath them (conflict > modified > rest) */
  const gitMark = useExplorer((s): GitFileStatus | null => {
    const files = s.git[ws]?.files
    if (!files) return null
    const direct = files[node.rel]
    if (direct) return direct
    if (node.type !== "directory") return null
    const prefix = node.rel + "/"
    let mark: GitFileStatus | null = null
    for (const p in files) {
      if (!p.startsWith(prefix)) continue
      const st = files[p]
      if (st === "conflicted") return "conflicted"
      if (st === "modified") mark = "modified"
      else if (!mark) mark = st
    }
    return mark
  })
  const s = useExplorer
  /* reveal() bumps revealSeq after expanding+selecting — the focused
   * row scrolls itself into view so "Reveal in Explorer" lands on it */
  const focused = useExplorer(
    (s) => s.selected?.ws === ws && s.selected.path === node.rel
  )
  const revealSeq = useExplorer((s) => s.revealSeq)
  const rowRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ block: "nearest" })
  }, [revealSeq, focused])

  const isDir = node.type === "directory"
  const isCut = useExplorer(
    (s) =>
      s.clipboard?.op === "cut" &&
      s.clipboard.ws === ws &&
      s.clipboard.path === node.rel
  )
  const [dropTarget, setDropTarget] = useState(false)
  const Icon = fileIcon(node.name, node.type)
  const DirIcon = expanded ? FolderOpen : Folder

  /* drag-to-move/upload: dirs accept drops into themselves; FILES
   * accept them into their parent dir — same rule as VS Code's tree
   * (dropping onto file.nbk must never try to create file.nbk/x). The
   * store still refuses self/descendant internal moves. */
  const dropDir = isDir ? node.rel : parentDir(node.rel)
  const acceptDrop = (e: React.DragEvent): boolean =>
    e.dataTransfer.types.includes(FILE_DRAG_MIME) || hasOsFiles(e)

  const row = (
    <div
      ref={rowRef}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "copyMove"
        // dirs drag too — a folder dropped on the canvas becomes a
        // String node of its path (the `dir` flag tells pane drop
        // zones not to try opening it as a file tab). `abs` carries the
        // absolute fs path for drop targets that feed the OS (script
        // nodes, file readers); `path` stays workspace-relative for
        // consumers that resolve through the workspace API
        e.dataTransfer.setData(
          FILE_DRAG_MIME,
          JSON.stringify({ ws, path: node.rel, title: node.name, dir: isDir, abs: absPath(ws, node.rel) })
        )
      }}
      onDragOver={(e) => {
        if (acceptDrop(e)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = "move"
          setDropTarget(true)
        }
      }}
      onDragLeave={() => setDropTarget(false)}
      onDrop={(e) => {
        setDropTarget(false)
        if (hasOsFiles(e)) {
          e.preventDefault()
          e.stopPropagation()
          ingestDrop(ws, dropDir, e)
          return
        }
        const d = readDrag(e)
        if (d && d.ws === ws && d.path !== node.rel) {
          e.preventDefault()
          e.stopPropagation()
          const st = s.getState()
          /* dragging a SELECTED row moves the whole selection; an
           * unselected row drags alone. Top-level only — moving a dir
           * and its selected child would double-move the child. */
          const paths = st.selection.has(key(ws, d.path))
            ? [...st.selection]
                .filter((k) => k.startsWith(ws + " "))
                .map((k) => k.slice(ws.length + 1))
                .filter(
                  (p, _, all) =>
                    !all.some((q) => q !== p && p.startsWith(q + "/"))
                )
                .filter(
                  (p) => p !== node.rel && !node.rel.startsWith(p + "/")
                )
            : [d.path]
          void (async () => {
            for (const p of paths)
              await s.getState().moveInto(ws, p, dropDir)
          })()
        }
      }}
      onClick={(e) => {
        s.getState().select(ws, node.rel, {
          shift: e.shiftKey,
          meta: e.metaKey || e.ctrlKey,
        })
        /* modifier clicks select only — don't open the file or
         * toggle the dir while building a multi-selection */
        if (e.shiftKey || e.metaKey || e.ctrlKey) return
        if (isDir) void s.getState().toggleExpand(ws, node.rel)
        else void useWorkbench.getState().openFile(ws, node.rel)
      }}
      onDoubleClick={() => {
        if (!isDir)
          useWorkbench.getState().pin(fileTabId(ws, node.rel))
      }}
      className={cn(
        "flex h-7 cursor-pointer items-center gap-1.5 pr-2 text-xs select-none",
        // inset accent bar — selected stays readable without a loud fill
        selected
          ? "bg-accent text-foreground shadow-[inset_2px_0_0_var(--primary)]"
          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
        isCut && "opacity-50",
        gitMark === "ignored" && "opacity-40",
        dropTarget && "bg-primary/15 text-foreground ring-1 ring-inset ring-primary/40"
      )}
      style={{ paddingLeft: depth * 12 + 6 }}
      title={node.rel}
    >
      {isDir ? (
        <>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <DirIcon className="h-3.5 w-3.5 shrink-0 text-primary/80" />
        </>
      ) : (
        <>
          <span className="w-3.5 shrink-0" />
          <Icon className={cn("h-3.5 w-3.5 shrink-0", fileTone(node.name, node.type))} />
        </>
      )}
      {renaming ? (
        <InlineEdit
          initial={node.name}
          onCommit={(v) => void s.getState().commitRename(v)}
          onCancel={() => s.getState().cancelEdit()}
        />
      ) : (
        <span
          className={cn(
            "truncate",
            gitMark && gitMark !== "ignored" && GIT_TONE[gitMark]
          )}
        >
          {node.name}
        </span>
      )}
      {gitMark && GIT_LETTER[gitMark] && (
        <span
          className={cn(
            "ml-auto shrink-0 text-micro",
            GIT_TONE[gitMark]
          )}
        >
          {GIT_LETTER[gitMark]}
        </span>
      )}
    </div>
  )

  return (
    <>
      <NodeMenu ws={ws} rel={node.rel} isDir={isDir}>
        {row}
      </NodeMenu>
      {isDir && expanded && (
        <>
          {creating?.ws === ws && creating.dir === node.rel && (
            <div
              className="flex h-7 items-center pr-2"
              style={{ paddingLeft: (depth + 1) * 12 + 6 + 14 }}
            >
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
              <TreeNode key={c.rel} ws={ws} node={c} depth={depth + 1} />
            ))}
        </>
      )}
    </>
  )
}
