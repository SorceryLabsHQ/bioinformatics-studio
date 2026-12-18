/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Folder picker — directory browser for "open project folder" when the
 * native OS dialog is unavailable. Desktop starts on the real Desktop /
 * profile (never ~/.sorcery/.../workspace) with This PC / drive switching. */

import { useCallback, useEffect, useState } from "react"
import {
  ArrowUp,
  Eye,
  EyeOff,
  FolderClosed,
  FolderOpen,
  HardDrive,
  Home,
  Loader2,
  RefreshCw,
} from "lucide-react"
import { toast } from "sonner"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { api } from "@/lib/api"
import { useExplorer } from "@/stores/explorer"

type Shortcuts = {
  home: string
  desktop: string
  documents: string | null
  computer: string | null
}

type Listing = {
  path: string
  parent: string | null
  home: string
  shortcuts?: Shortcuts
  dirs: { name: string; path: string }[]
  truncated: boolean
  error: string | null
}

function folderLabel(path: string): string {
  if (path === "computer") return "This PC"
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean)
  return parts[parts.length - 1] || path
}

export function FolderPickerDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [listing, setListing] = useState<Listing | null>(null)
  const [loading, setLoading] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [pastePath, setPastePath] = useState("")

  const navigate = useCallback(
    async (path?: string, showHidden = hidden) => {
      setLoading(true)
      setFailed(null)
      try {
        const res = await api.browseDirs(path, showHidden)
        setListing(res)
        setSelected(null)
      } catch (e) {
        setFailed(e instanceof Error ? e.message : String(e))
      } finally {
        setLoading(false)
      }
    },
    [hidden]
  )

  useEffect(() => {
    if (open) void navigate(undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  useEffect(() => {
    if (open && listing) void navigate(listing.path, hidden)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden])

  const choose = async (override?: string) => {
    const path = (override ?? selected ?? listing?.path)?.trim()
    if (!path || path === "computer") return
    try {
      await useExplorer.getState().addWorkspace(path)
      toast.success(`Opened ${folderLabel(path)}`)
      onOpenChange(false)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "couldn't open folder")
    }
  }

  const sc = listing?.shortcuts
  const showComputer = !!sc?.computer

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[60vw] min-w-[60vw] max-w-[calc(100%-2rem)] p-0 overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <DialogTitle className="text-sm font-medium">Open project folder</DialogTitle>
          <div className="flex items-center gap-1">
            <button
              title={hidden ? "hide hidden folders" : "show hidden folders"}
              onClick={() => setHidden((h) => !h)}
              className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </button>
            <button
              title="refresh"
              onClick={() => void navigate(listing?.path)}
              className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1 border-b border-border px-3 py-1.5">
          {showComputer && (
            <button
              type="button"
              onClick={() => void navigate("computer")}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <HardDrive className="h-3 w-3" />
              This PC
            </button>
          )}
          {sc?.home && (
            <button
              type="button"
              onClick={() => void navigate(sc.home)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Home className="h-3 w-3" />
              Home
            </button>
          )}
          {sc?.desktop && (
            <button
              type="button"
              onClick={() => void navigate(sc.desktop)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <FolderOpen className="h-3 w-3" />
              Desktop
            </button>
          )}
          {sc?.documents && (
            <button
              type="button"
              onClick={() => void navigate(sc.documents!)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <FolderClosed className="h-3 w-3" />
              Documents
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
          <button
            disabled={!listing?.parent || loading}
            onClick={() => listing?.parent && void navigate(listing.parent)}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <div className="min-w-0 flex-1 truncate font-mono text-micro text-muted-foreground" title={listing?.path}>
            {listing?.path === "computer" ? "This PC" : (listing?.path ?? "…")}
          </div>
        </div>

        <div className="h-72 overflow-y-auto py-1">
          {loading && (
            <div className="flex h-full items-center justify-center text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          )}
          {!loading && failed && (
            <div className="px-4 py-6 text-center text-xs text-destructive">{failed}</div>
          )}
          {!loading && !failed && listing?.error && (
            <div className="px-4 py-6 text-center text-xs text-muted-foreground">{listing.error}</div>
          )}
          {!loading && !failed && !listing?.error && listing?.dirs.length === 0 && (
            <div className="px-4 py-6 text-center text-xs text-muted-foreground">
              no subfolders — pick this one with the button below
            </div>
          )}
          {!loading &&
            !failed &&
            listing?.dirs.map((d) => (
              <button
                key={d.path}
                onClick={() => setSelected(d.path)}
                onDoubleClick={() => void navigate(d.path)}
                className={cn(
                  "flex w-full items-center gap-2 px-4 py-1 text-left text-xs hover:bg-accent",
                  selected === d.path && "bg-accent"
                )}
                title={`${d.path} — double-click to enter`}
              >
                {listing.path === "computer" ? (
                  <HardDrive className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : selected === d.path ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-primary" />
                ) : (
                  <FolderClosed className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{d.name}</span>
              </button>
            ))}
        </div>
        {listing?.truncated && (
          <div className="border-t border-border px-4 py-1 text-micro text-muted-foreground">
            showing the first 500 folders
          </div>
        )}

        {/* Paste a path from File Explorer's address bar */}
        <div className="flex items-center gap-2 border-t border-border px-3 py-2">
          <input
            value={pastePath}
            onChange={(e) => setPastePath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && pastePath.trim()) void choose(pastePath)
            }}
            placeholder="or paste a folder path from File Explorer…"
            className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 font-mono text-micro text-foreground placeholder:text-muted-foreground"
          />
          <button
            type="button"
            disabled={!pastePath.trim()}
            onClick={() => void choose(pastePath)}
            className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            open path
          </button>
          <button
            type="button"
            title="Open File Explorer"
            onClick={() => void api.openExplorer(listing?.path === "computer" ? undefined : listing?.path).catch(() => {})}
            className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Explorer
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
          <div className="min-w-0 flex-1 truncate text-micro text-muted-foreground">
            {selected ?? (listing?.path === "computer" ? "" : listing?.path) ?? ""}
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => onOpenChange(false)}
              className="rounded-md px-3 py-1 text-xs text-muted-foreground hover:bg-accent"
            >
              cancel
            </button>
            <button
              onClick={() => void choose()}
              disabled={!listing || loading || (listing.path === "computer" && !selected)}
              className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {selected ? "open selected folder" : "open this folder"}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
