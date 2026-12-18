/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileIcon,
  FolderClosed,
  FolderOpen,
} from "lucide-react"
import { api } from "@/lib/api"
import { HubError, HubLoading } from "./states"
import { cn } from "@/lib/utils"

/* Read-only git tree browser — the hub's `tree` endpoint returns a flat
 * path list; we fold it into nested dirs client-side. Clicking a file
 * loads it through the `file` endpoint for the selected ref. */

interface TreeEntry {
  path: string
  size: number
  is_binary?: boolean
}

interface DirNode {
  name: string
  dirs: Map<string, DirNode>
  files: TreeEntry[]
}

function buildTree(entries: TreeEntry[]): DirNode {
  const root: DirNode = { name: "", dirs: new Map(), files: [] }
  for (const e of entries) {
    const parts = e.path.split("/")
    let node = root
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part))
        node.dirs.set(part, { name: part, dirs: new Map(), files: [] })
      node = node.dirs.get(part)!
    }
    node.files.push(e)
  }
  return root
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function FileTree({ id, ref: versionRef }: { id: string; ref?: string }) {
  const [entries, setEntries] = useState<TreeEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]))
  const [selected, setSelected] = useState<string | null>(null)
  const [content, setContent] = useState<
    { text: string; binary: boolean } | null | "loading"
  >(null)

  const load = useCallback(async () => {
    setError(null)
    setEntries(null)
    setSelected(null)
    setContent(null)
    try {
      const d = await api.hubPackageSub<{ tree: TreeEntry[] }>(
        id,
        "tree",
        versionRef ? { ref: versionRef } : undefined,
      )
      setEntries(d.tree)
      // top-level dirs open by default
      setExpanded(new Set(["", ...d.tree
        .filter((e) => e.path.includes("/"))
        .map((e) => e.path.split("/")[0])]))
    } catch {
      setError("Couldn't load the file tree")
    }
  }, [id, versionRef])

  useEffect(() => {
    void load()
  }, [load])

  const openFile = async (path: string) => {
    setSelected(path)
    setContent("loading")
    try {
      const d = await api.hubPackageSub<{
        path: string
        content?: string
        content_b64?: string
      }>(id, "file", {
        path,
        ...(versionRef ? { ref: versionRef } : {}),
      })
      if (d.content_b64 !== undefined) {
        setContent({ text: "", binary: true })
      } else {
        setContent({ text: d.content ?? "", binary: false })
      }
    } catch {
      setContent({ text: "", binary: false })
    }
  }

  const root = useMemo(() => (entries ? buildTree(entries) : null), [entries])

  if (error) return <HubError message={error} onRetry={() => void load()} />
  if (!root) return <HubLoading label="Loading files…" />
  if (root.files.length === 0 && root.dirs.size === 0)
    return (
      <p className="p-4 text-xs text-muted-foreground">This package is empty.</p>
    )

  const renderDir = (node: DirNode, prefix: string, depth: number) => {
    const dirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b))
    const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path))
    return (
      <div key={prefix}>
        {dirs.map(([name, dir]) => {
          const key = prefix ? `${prefix}/${name}` : name
          const open = expanded.has(key)
          return (
            <div key={key}>
              <button
                className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[0.7rem] hover:bg-muted/60"
                style={{ paddingLeft: `${depth * 12 + 6}px` }}
                onClick={() =>
                  setExpanded((s) => {
                    const next = new Set(s)
                    if (open) next.delete(key)
                    else next.add(key)
                    return next
                  })
                }
              >
                {open ? (
                  <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                )}
                {open ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                ) : (
                  <FolderClosed className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                )}
                <span className="truncate font-medium">{name}</span>
              </button>
              {open && renderDir(dir, key, depth + 1)}
            </div>
          )
        })}
        {files.map((f) => {
          const name = f.path.split("/").pop()!
          return (
            <button
              key={f.path}
              className={cn(
                "flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[0.7rem] hover:bg-muted/60",
                selected === f.path && "bg-muted",
              )}
              style={{ paddingLeft: `${depth * 12 + 22}px` }}
              onClick={() => void openFile(f.path)}
            >
              {f.is_binary ? (
                <FileIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-500" />
              )}
              <span className="truncate">{name}</span>
              <span className="ml-auto shrink-0 text-[0.6rem] text-muted-foreground">
                {fmtSize(f.size)}
              </span>
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0">
      <div className="w-56 shrink-0 overflow-y-auto border-r border-border p-2">
        {renderDir(root, "", 0)}
      </div>
      <div className="min-w-0 flex-1 overflow-auto">
        {content === null ? (
          <p className="p-4 text-xs text-muted-foreground">
            Select a file to preview.
          </p>
        ) : content === "loading" ? (
          <HubLoading label="Loading file…" />
        ) : content.binary ? (
          <p className="p-4 text-xs text-muted-foreground">
            Binary file — preview unavailable.
          </p>
        ) : (
          <pre className="p-4 font-mono text-[0.7rem] leading-relaxed whitespace-pre-wrap">
            {content.text}
          </pre>
        )}
      </div>
    </div>
  )
}
