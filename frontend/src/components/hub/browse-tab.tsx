/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useRef, useState } from "react"
import {
  CheckCircle2,
  ChevronDown,
  Download,
  Loader2,
  RefreshCw,
  Search,
  Square,
} from "lucide-react"
import {
  api,
  ApiError,
  type HubInstallResult,
  type HubPackage,
} from "@/lib/api"
import { useHub, isInstalled } from "@/stores/hub"
import { track } from "@/lib/posthog"
import {
  useInstalls, taskPhase, type InstallTask,
} from "@/stores/installs"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { PackageDetail } from "./package-detail"
import { InstallResultDialog } from "./install-result"
import { HubEmpty, HubError, HubLoading } from "./states"
import { useHubIcon } from "./use-hub-icon"
import { PackAvatar, packAvatarSeed } from "@/lib/avatar"
import { OwnerLink } from "./owner-link"

/* Browse — anonymous-capable public discovery. Search is debounced;
 * clicking a card opens the detail view; hovering a card reveals a
 * quick-install button (Bio-style compact rows). */

/* Module-level list cache — the registry walk is the expensive part;
 * remounts and repeat queries serve from memory for LIST_TTL_MS while
 * server-side caches cover the hub itself. bustBrowseCache() clears it
 * after publishes so a new package shows up immediately. */
const LIST_TTL_MS = 120_000
const _listCache = new Map<string, { at: number; packages: HubPackage[] }>()

export function bustBrowseCache() {
  _listCache.clear()
}

export function BrowseTab({
  onNeedAuth,
  initialPack = null,
}: {
  onNeedAuth: () => void
  /* sorcery://install deep link — open this pack's detail instead of
   * the search list (PackageDetail fetches by id, so a pack missing
   * from list results still renders) */
  initialPack?: string | null
}) {
  const status = useHub((s) => s.status)
  const installed = useHub((s) => s.installed)
  const refreshInstalled = useHub((s) => s.refreshInstalled)
  const scrollDepth = useRef(new Map<string, number>())
  const [q, setQ] = useState("")
  const [packages, setPackages] = useState<HubPackage[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [selected, setSelected] = useState<string | null>(initialPack)
  const installTasks = useInstalls((s) => s.items)
  const [installResult, setInstallResult] =
    useState<HubInstallResult | null>(null)
  const [installError, setInstallError] = useState<string | null>(null)
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(async (query: string, force = false) => {
    setError(null)
    const key = query.trim().toLowerCase()
    const hit = _listCache.get(key)
    if (hit && !force && Date.now() - hit.at < LIST_TTL_MS) {
      setPackages(hit.packages)
      return
    }
    try {
      const d = await api.hubPackages({ q: query, limit: 200 })
      _listCache.set(key, { at: Date.now(), packages: d.packages })
      setPackages(d.packages)
      track("hub_searched", { results: d.packages.length, has_query: key.length > 0 })
    } catch (e) {
      // A 504/timeout must not blank Browse when we already showed a list.
      const stale = _listCache.get(key)
      setError(e instanceof ApiError ? e.message : "Couldn't load packages")
      if (stale) setPackages(stale.packages)
      else setPackages((prev) => prev)
    }
  }, [])

  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current)
    debounce.current = setTimeout(() => void load(q), 250)
    return () => {
      if (debounce.current) clearTimeout(debounce.current)
    }
  }, [q, load])

  const refresh = async () => {
    setRefreshing(true)
    await load(q, true)
    setRefreshing(false)
  }

  const quickInstall = async (id: string, nodesOnly = false) => {
    setInstallError(null)
    const { result, error } = await useInstalls.getState().install({
      key: `hub:${id}`,
      packId: id,
      label: id,
      kind: "hub",
      nodesOnly,
    })
    if (result) {
      setInstallResult(result)
      await refreshInstalled()
    } else if (error instanceof ApiError && error.status === 401) {
      onNeedAuth()
    } else if (error) {
      setInstallError(
        error instanceof ApiError ? error.message : "Install failed",
      )
    }
  }

  if (status && !status.reachable)
    return (
      <HubError
        message="Sorcery Hub registry is unreachable"
        onRetry={() => void useHub.getState().refreshStatus()}
      />
    )

  if (selected) {
    const meta = packages?.find((p) => p.id === selected)
    return (
      <PackageDetail
        id={selected}
        meta={meta}
        onBack={() => setSelected(null)}
        onNeedAuth={onNeedAuth}
      />
    )
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <Input
          aria-label="Search packages"
          placeholder="Search packages…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="h-7 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
        />
        {packages !== null && (
          <span className="shrink-0 text-[0.65rem] text-muted-foreground">
            {packages.length} package{packages.length === 1 ? "" : "s"}
          </span>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => void refresh()}
          disabled={refreshing}
          aria-label="Refresh packages"
        >
          <RefreshCw
            className={refreshing ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"}
          />
        </Button>
      </div>

      {installError && (
        <div
          className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive"
          role="alert"
        >
          {installError}
        </div>
      )}

      <ScrollArea
        className="min-h-0 flex-1"
        onScrollCapture={(e) => {
          const el = e.currentTarget.querySelector("[data-radix-scroll-area-viewport]")
          if (!el) return
          const max = el.scrollHeight - el.clientHeight
          if (max <= 0) return
          const pct = Math.round((el.scrollTop / max) * 100)
          const bucket = Math.floor(pct / 25) * 25
          const prev = scrollDepth.current.get("max") ?? -1
          if (bucket > prev) {
            scrollDepth.current.set("max", bucket)
            track("hub_scrolled", { depth_pct: bucket, total: packages?.length ?? 0 })
          }
        }}
      >
        {error ? (
          <HubError message={error} onRetry={() => void refresh()} />
        ) : packages === null ? (
          <HubLoading label="Loading packages…" />
        ) : packages.length === 0 ? (
          <HubEmpty
            title={q ? `No packages match "${q}"` : "No packages published yet"}
            hint={q ? "Try a different search" : undefined}
          />
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3 p-4">
            {packages.map((p) => (
              <PackageCard
                key={p.id}
                pkg={p}
                installed={isInstalled(installed, p.id)}
                task={installTasks.find((t) => t.key === `hub:${p.id}`)}
                onOpen={() => { setSelected(p.id); track("hub_pack_viewed", { pack_id: p.id }) }}
                onInstall={(nodesOnly) => void quickInstall(p.id, nodesOnly)}
              />
            ))}
          </div>
        )}
      </ScrollArea>

      {installResult && (
        <InstallResultDialog
          result={installResult}
          onClose={() => setInstallResult(null)}
        />
      )}
    </div>
  )
}

/* Bio-style compact card: icon, name+version+downloads, description,
 * tags; hover reveals the quick-install button. */
function PackageCard({
  pkg,
  installed,
  task,
  onOpen,
  onInstall,
}: {
  pkg: HubPackage
  installed: boolean
  task?: InstallTask
  onOpen: () => void
  onInstall: (nodesOnly?: boolean) => void
}) {
  const icon = useHubIcon(pkg.id)
  const installing = task?.status === "running"
  const phase = installing ? taskPhase(task!) : null
  return (
    <div
      className="group flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3 transition-colors hover:bg-muted/40"
      onClick={onOpen}
      role="button"
      tabIndex={0}
      aria-label={`Open ${pkg.display_name || pkg.name}`}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          onOpen()
        }
      }}
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-primary/10">
        {icon ? (
          <img
            src={icon}
            alt={pkg.display_name || pkg.name}
            className="h-full w-full object-cover"
          />
        ) : (
          <PackAvatar name={packAvatarSeed(pkg.id)} size={40} />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">
            {pkg.display_name || pkg.name}
          </span>
          {pkg.latest_version && (
            <Badge variant="secondary" className="shrink-0 text-[0.6rem]">
              v{pkg.latest_version}
            </Badge>
          )}
          {pkg.visibility === "private" && (
            <Badge variant="outline" className="shrink-0 text-[0.6rem]">
              private
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[0.65rem] text-muted-foreground">
          <span className="flex min-w-0 items-center">
            <OwnerLink owner={pkg.owner} avatarUrl={pkg.owner_avatar} />
            <span className="truncate text-muted-foreground/70">
              /{pkg.name}
            </span>
          </span>
          {(pkg.download_count ?? 0) > 0 && (
            <span className="flex shrink-0 items-center gap-0.5">
              <Download className="h-2.5 w-2.5" />
              {pkg.download_count}
            </span>
          )}
        </div>
        {pkg.description && (
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
            {pkg.description}
          </p>
        )}
        {pkg.tags.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {pkg.tags.slice(0, 4).map((t) => (
              <Badge key={t} variant="outline" className="text-[0.6rem]">
                {t}
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {installed ? (
          <Badge variant="secondary" className="gap-1 text-[0.65rem]">
            <CheckCircle2 className="h-3 w-3" /> Installed
          </Badge>
        ) : installing && task ? (
          <>
            {/* clicking the phase opens the live log dialog */}
            <Button
              size="sm"
              variant="outline"
              className="gap-1 text-xs"
              title="Show install logs"
              aria-label={`Show install logs for ${pkg.display_name || pkg.name}`}
              onClick={(e) => {
                e.stopPropagation()
                useInstalls.getState().setOpen(task.key, true)
              }}
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {phase ?? "Installing…"}
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive"
              title="Stop install"
              aria-label={`Stop installing ${pkg.display_name || pkg.name}`}
              onClick={(e) => {
                e.stopPropagation()
                void useInstalls.getState().cancel(task.key)
              }}
            >
              <Square className="h-3 w-3" />
            </Button>
          </>
        ) : (
          <div className="flex items-center opacity-0 transition-opacity group-hover:opacity-100">
            <Button
              size="sm"
              variant="outline"
              className="gap-1 rounded-r-none text-xs"
              aria-label={`Install ${pkg.display_name || pkg.name}`}
              onClick={(e) => {
                e.stopPropagation()
                onInstall()
              }}
            >
              <Download className="h-3.5 w-3.5" />
              Install
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-l-none border-l-0 px-1.5"
                  aria-label="Install options"
                  onClick={(e) => e.stopPropagation()}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={() => onInstall(true)}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex flex-col">
                    <span>Install nodes only</span>
                    <span className="text-[0.65rem] text-muted-foreground">
                      Skip environment setup and install.sh
                    </span>
                  </div>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
    </div>
  )
}
