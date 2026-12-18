/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useState } from "react"
import {
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
} from "lucide-react"
import { api, ApiError, type HubInstalledPack } from "@/lib/api"
import { confirmDialog } from "@/lib/confirm"
import { useHub } from "@/stores/hub"
import { refreshCustomPalette } from "@/stores/installs"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { HubEmpty } from "./states"
import { PackageDetail } from "./package-detail"
import { LocalPackageDetail } from "./local-detail"
import { useHubIcon } from "./use-hub-icon"
import { PackAvatar, packAvatarSeed } from "@/lib/avatar"

/* Installed — packs living in THIS sorcery user's node scope. The data
 * is local (CustomNodeStore via /api/hub/installed), so this tab works
 * even when the registry is offline. Cards mirror Browse/My Packages;
 * clicking one opens the matching detail view (cloud or local draft). */

export function InstalledTab() {
  const installed = useHub((s) => s.installed)
  const refreshInstalled = useHub((s) => s.refreshInstalled)
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [q, setQ] = useState("")
  const [selected, setSelected] = useState<{
    kind: "local" | "cloud"
    id: string
  } | null>(null)

  const load = async () => {
    setError(null)
    try {
      await refreshInstalled()
      setLoaded(true)
    } catch {
      setLoaded(true)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const refresh = async () => {
    setRefreshing(true)
    try {
      await load()
    } finally {
      setRefreshing(false)
    }
  }

  const uninstall = async (p: HubInstalledPack) => {
    const id = p.id
    /* nodes deleted out-of-band (palette/files) leave a partial or
     * orphaned record — warn and confirm before force-removing the
     * entry and sweeping whatever is left */
    if (p.orphaned || (p.missing ?? 0) > 0) {
      const ok = await confirmDialog({
        title: `Force-remove ${id}?`,
        description: p.orphaned
          ? "All of this package's nodes were already deleted outside the hub — only its install record is left. Remove the record?"
          : `${p.missing} of ${p.expected} nodes are already missing (deleted outside the hub?). Remove the remaining nodes and the install record?`,
        confirmText: "Force remove",
        destructive: true,
      })
      if (!ok) return
    }
    setBusy(id)
    setError(null)
    try {
      // local drafts carry "local:<name>" pack ids — a different
      // endpoint than registry packs (no hub round-trip needed)
      if (id.startsWith("local:")) {
        await api.hubLocalUninstall(id.slice(6))
      } else {
        await api.hubUninstall(id)
      }
      await refreshInstalled()
      /* drop the pack's nodes from the palette too — the hub.uninstall
       * ws event does this when bound; don't depend on the socket */
      void refreshCustomPalette()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Uninstall failed")
    } finally {
      setBusy(null)
    }
  }

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return installed
    return installed.filter(
      (p) =>
        p.id.toLowerCase().includes(needle) ||
        p.nodes.some(
          (n) =>
            n.title.toLowerCase().includes(needle) ||
            n.node_id.toLowerCase().includes(needle),
        ),
    )
  }, [installed, q])

  if (selected?.kind === "local") {
    return (
      <LocalPackageDetail
        name={selected.id}
        onBack={() => {
          setSelected(null)
          void load()
        }}
        onNeedAuth={() => {}}
        onPublished={(cloudId) => setSelected({ kind: "cloud", id: cloudId })}
      />
    )
  }
  if (selected?.kind === "cloud") {
    return (
      <PackageDetail
        id={selected.id}
        onBack={() => {
          setSelected(null)
          void load()
        }}
        onNeedAuth={() => {}}
      />
    )
  }

  return (
    <div className="flex h-full flex-col">
      {/* ── toolbar — same row Browse/My Packages use ── */}
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <Input
          aria-label="Search installed packages"
          placeholder="Search installed…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="h-7 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
        />
        {loaded && (
          <span className="shrink-0 text-[0.65rem] text-muted-foreground">
            {filtered.length} pack{filtered.length === 1 ? "" : "s"} installed
          </span>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => void refresh()}
          disabled={refreshing}
          aria-label="Refresh installed"
        >
          <RefreshCw
            className={refreshing ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"}
          />
        </Button>
      </div>
      {error && (
        <div
          className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive"
          role="alert"
        >
          {error}
        </div>
      )}
      <ScrollArea className="min-h-0 flex-1">
        {!loaded ? (
          <HubEmpty title="Loading…" />
        ) : filtered.length === 0 && !error ? (
          <HubEmpty
            title={
              q ? `No packages match "${q}"` : "Nothing installed"
            }
            hint={q ? "Try a different search" : "Install nodes from the Browse tab"}
          />
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3 p-4">
            {filtered.map((p) => (
              <InstalledCard
                key={p.id}
                pack={p}
                busy={busy === p.id}
                onOpen={
                  /* bare-name packs (manual uploads, nodepack installs)
                   * have no registry page — opening one 405s */
                  p.id.startsWith("local:")
                    ? () =>
                        setSelected({ kind: "local", id: p.id.slice(6) })
                    : p.id.includes("/")
                      ? () => setSelected({ kind: "cloud", id: p.id })
                      : undefined
                }
                onUninstall={() => void uninstall(p)}
              />
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  )
}

/* Same anatomy as the Browse/My Packages cards: icon tile, name +
 * badges, id · node-count line, node chips as the tag row; hover reveals
 * the uninstall action. */
function InstalledCard({
  pack,
  busy,
  onOpen,
  onUninstall,
}: {
  pack: HubInstalledPack
  busy: boolean
  onOpen?: () => void
  onUninstall: () => void
}) {
  const isLocal = pack.id.startsWith("local:")
  const icon = useHubIcon(isLocal || !pack.id.includes("/") ? null : pack.id)
  const title = pack.id.split("/").pop() ?? pack.id
  const missing = pack.missing ?? 0
  const damaged = !!pack.orphaned || missing > 0

  const action = (
    <Button
      size="sm"
      variant="outline"
      className={`shrink-0 gap-1 text-xs text-destructive transition-opacity hover:bg-destructive/10 hover:text-destructive ${
        busy || damaged ? "" : "opacity-0 group-hover:opacity-100"
      }`}
      disabled={busy}
      aria-label={`Uninstall ${pack.id}`}
      onClick={(e) => {
        e.stopPropagation()
        onUninstall()
      }}
    >
      <Trash2 className="h-3.5 w-3.5" />
      {busy ? "Removing…" : damaged ? "Force remove" : "Uninstall"}
    </Button>
  )

  return (
    <div
      className={`group flex items-start gap-3 rounded-lg border bg-card p-3 transition-colors ${
        damaged ? "border-amber-500/40" : "border-border"
      } ${onOpen ? "cursor-pointer hover:bg-muted/40" : ""}`}
      title={onOpen ? undefined : "Installed from an uploaded pack — no registry page"}
      onClick={onOpen}
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen ? 0 : undefined}
      aria-label={onOpen ? `Open ${title}` : undefined}
      onKeyDown={(e) => {
        if (onOpen && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault()
          onOpen()
        }
      }}
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-primary/10">
        {icon ? (
          <img src={icon} alt={title} className="h-full w-full object-cover" />
        ) : (
          <PackAvatar name={packAvatarSeed(pack.id)} size={40} />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{title}</span>
          {pack.version && (
            <Badge variant="secondary" className="shrink-0 text-[0.6rem]">
              v{pack.version}
            </Badge>
          )}
          {isLocal && (
            <Badge variant="outline" className="shrink-0 text-[0.6rem]">
              local
            </Badge>
          )}
          {damaged && (
            <Badge
              variant="outline"
              className="shrink-0 gap-0.5 border-amber-500/50 text-[0.6rem] text-amber-600 dark:text-amber-400"
            >
              <TriangleAlert className="h-2.5 w-2.5" />
              {pack.orphaned ? "missing" : `${missing} missing`}
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[0.65rem] text-muted-foreground">
          <span className="truncate font-mono">{pack.id}</span>
          <span className="shrink-0">
            · {pack.node_count} node{pack.node_count === 1 ? "" : "s"}
          </span>
        </div>
        {damaged && (
          <div className="mt-1.5 flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5">
            <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0 flex-1 text-[0.65rem] leading-snug text-amber-700 dark:text-amber-400">
              {pack.orphaned
                ? "Nodes were deleted outside the hub — only the install record remains"
                : `${missing} of ${pack.expected ?? pack.node_count} nodes were deleted outside the hub`}
            </span>
            {action}
          </div>
        )}
        {pack.nodes.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {pack.nodes.slice(0, 4).map((n) => (
              <Badge
                key={n.node_id}
                variant="outline"
                className="text-[0.6rem]"
                title={n.node_id}
              >
                {n.title}
              </Badge>
            ))}
            {pack.nodes.length > 4 && (
              <Badge variant="outline" className="text-[0.6rem]">
                +{pack.nodes.length - 4}
              </Badge>
            )}
          </div>
        )}
        {pack.installed_at && (
          <div className="mt-1.5 text-[0.65rem] text-muted-foreground">
            Installed{" "}
            {new Date(pack.installed_at * 1000).toLocaleDateString()}
          </div>
        )}
      </div>

      {!damaged && (
        <div className="flex shrink-0 items-center">{action}</div>
      )}
    </div>
  )
}
