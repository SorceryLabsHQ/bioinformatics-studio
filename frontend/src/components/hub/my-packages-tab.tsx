/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useState, type ReactNode } from "react"
import {
  CheckCircle2,
  Download,
  Globe2,
  Loader2,
  Lock,
  LogIn,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react"
import {
  api,
  ApiError,
  type HubNodeSpec,
  type HubPackage,
  type LocalPackage,
} from "@/lib/api"
import { useHub } from "@/stores/hub"
import { confirmDialog } from "@/lib/confirm"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { PackageDetail } from "./package-detail"
import { LocalPackageDetail } from "./local-detail"
import { NodeEditorDialog } from "./node-editor"
import { HubEmpty, HubError, HubLoading } from "./states"
import { useHubIcon, useLocalIcon } from "./use-hub-icon"
import { PackAvatar, packAvatarSeed } from "@/lib/avatar"
import { OwnerLink } from "./owner-link"
import { bustBrowseCache } from "./browse-tab"

/* My Packages — two kinds of ownership:
 *
 *   Local drafts  — live in your own workspace store; create/edit/
 *                   install with NO hub sign-in. "New package" always
 *                   lands here.
 *   On the hub    — your published repos on the registry; needs a hub
 *                   sign-in to list and edit.
 *
 * A draft publishes to owner/name on the registry (sign-in asked at
 * that point) and links back — Bio's local/cloud split. */

export function MyPackagesTab({ onNeedAuth }: { onNeedAuth: () => void }) {
  const status = useHub((s) => s.status)
  const [q, setQ] = useState("")
  const [mine, setMine] = useState<HubPackage[] | null>(null)
  const [locals, setLocals] = useState<LocalPackage[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [selected, setSelected] = useState<{
    kind: "local" | "cloud"
    id: string
    /** draft name when this repo is a draft's published copy */
    managedBy?: string
  } | null>(null)

  const signedIn = !!status?.signed_in

  const load = useCallback(async () => {
    setError(null)
    try {
      const l = await api.hubLocalPackages()
      setLocals(l.packages)
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : "Couldn't load local drafts",
      )
    }
    const username = useHub.getState().status?.username
    if (!username) {
      setMine([])
      return
    }
    try {
      const d = await api.hubPackages({ owner: username, limit: 200 })
      setMine(d.packages)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn't load your packages")
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, status?.username])

  const refresh = async () => {
    setRefreshing(true)
    await load()
    setRefreshing(false)
  }

  // client-side filter — same fields as the registry search so local
  // drafts and cloud packages behave identically under one query
  const needle = q.trim().toLowerCase()
  const filteredLocals = (locals ?? []).filter(
    (p) =>
      !needle ||
      [p.name, p.display_name, p.description, ...(p.tags ?? [])]
        .join(" ")
        .toLowerCase()
        .includes(needle),
  )
  const filteredMine = (mine ?? []).filter(
    (p) =>
      !needle ||
      [p.id, p.display_name, p.description, ...(p.tags ?? [])]
        .join(" ")
        .toLowerCase()
        .includes(needle),
  )
  const privateMine = filteredMine.filter((p) => p.visibility === "private")
  const publicMine = filteredMine.filter((p) => p.visibility !== "private")
  /* a published repo whose id matches a draft's published_id is the
   * draft's RELEASED copy — the draft stays the working copy, so the
   * published view is read-only and changes go through the draft's
   * own publish flow. Repos with no linked draft (API/git pushes,
   * deleted drafts) keep full editing. */
  const draftFor = new Map(
    (locals ?? [])
      .filter((l) => l.published_id)
      .map((l) => [l.published_id as string, l.name]),
  )
  const count =
    locals === null || mine === null
      ? null
      : filteredLocals.length + filteredMine.length

  if (selected?.kind === "local") {
    return (
      <LocalPackageDetail
        name={selected.id}
        onBack={() => {
          setSelected(null)
          void load()
        }}
        onNeedAuth={onNeedAuth}
        onPublished={(cloudId) => {
          setSelected({ kind: "cloud", id: cloudId, managedBy: selected.id })
          void load()
        }}
      />
    )
  }

  if (selected?.kind === "cloud") {
    const meta = mine?.find((p) => p.id === selected.id)
    const managedBy = selected.managedBy ?? draftFor.get(selected.id)
    return (
      <MyPackageDetail
        id={selected.id}
        meta={meta}
        linkedDraft={managedBy}
        onBack={() => {
          setSelected(null)
          void load()
        }}
        onNeedAuth={onNeedAuth}
      />
    )
  }

  return (
    <div className="flex h-full flex-col">
      {/* ── toolbar — same row Browse uses: search + count + actions ── */}
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <Input
          aria-label="Search your packages"
          placeholder="Search your packages…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="h-7 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
        />
        {count !== null && (
          <span className="shrink-0 text-[0.65rem] text-muted-foreground">
            {count} package{count === 1 ? "" : "s"}
          </span>
        )}
        {!signedIn && (
          <button
            className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            onClick={onNeedAuth}
            title="Sign in to publish drafts and manage hub packages"
          >
            <LogIn className="h-3.5 w-3.5" />
            Sign in
          </button>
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
        <Button
          size="sm"
          variant="outline"
          onClick={() => setCreateOpen(true)}
          className="h-7 shrink-0 gap-1 text-xs"
        >
          <Plus className="h-3.5 w-3.5" />
          New package
        </Button>
      </div>
      {actionError && (
        <div
          className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive"
          role="alert"
        >
          {actionError}
        </div>
      )}
      <ScrollArea className="min-h-0 flex-1">
        {error ? (
          <HubError message={error} onRetry={() => void load()} />
        ) : locals === null ? (
          <HubLoading label="Loading your packages…" />
        ) : count === 0 ? (
          <HubEmpty
            title={
              q
                ? `No packages match "${q}"`
                : locals.length === 0 && !signedIn
                  ? "No packages yet"
                  : "Nothing here yet"
            }
            hint={
              q
                ? "Try a different search"
                : signedIn
                  ? "Create a draft — publish it to the hub when you're ready"
                  : "Create a draft — or sign in to see your published packages"
            }
            action={
              !q ? (
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-1"
                    onClick={() => setCreateOpen(true)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New package
                  </Button>
                  {!signedIn && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="gap-1"
                      onClick={onNeedAuth}
                    >
                      <LogIn className="h-3.5 w-3.5" />
                      Sign in
                    </Button>
                  )}
                </div>
              ) : undefined
            }
          />
        ) : (
          <div className="flex flex-col gap-5 p-4">
            {/* drafts first — they're the work in progress; cloud repos
             *  split Private above Public so visibility is obvious at
             *  a glance, not only on hover */}
            {filteredLocals.length > 0 && (
              <CardSection
                icon={<Pencil className="h-3 w-3" />}
                label="Drafts"
                count={filteredLocals.length}
              >
                {filteredLocals.map((p) => (
                  <LocalPackageCard
                    key={`local:${p.id}`}
                    pkg={p}
                    onOpen={() => setSelected({ kind: "local", id: p.id })}
                    onError={setActionError}
                    onChanged={() => void load()}
                  />
                ))}
              </CardSection>
            )}
            {privateMine.length > 0 && (
              <CardSection
                icon={<Lock className="h-3 w-3" />}
                label="Private"
                count={privateMine.length}
              >
                {privateMine.map((p) => (
                  <MyPackageCard
                    key={p.id}
                    pkg={p}
                    linkedDraft={draftFor.get(p.id)}
                    onOpen={() =>
                      setSelected({
                        kind: "cloud",
                        id: p.id,
                        managedBy: draftFor.get(p.id),
                      })
                    }
                    onError={setActionError}
                    onChanged={() => void load()}
                  />
                ))}
              </CardSection>
            )}
            {publicMine.length > 0 && (
              <CardSection
                icon={<Globe2 className="h-3 w-3" />}
                label="Public"
                count={publicMine.length}
              >
                {publicMine.map((p) => (
                  <MyPackageCard
                    key={p.id}
                    pkg={p}
                    linkedDraft={draftFor.get(p.id)}
                    onOpen={() =>
                      setSelected({
                        kind: "cloud",
                        id: p.id,
                        managedBy: draftFor.get(p.id),
                      })
                    }
                    onError={setActionError}
                    onChanged={() => void load()}
                  />
                ))}
              </CardSection>
            )}
            {!signedIn && filteredMine.length === 0 && (
              <button
                className="flex min-h-24 flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                onClick={onNeedAuth}
              >
                <LogIn className="h-4 w-4" />
                Sign in to see your published packages
              </button>
            )}
          </div>
        )}
      </ScrollArea>
      <CreateDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(id) => {
          setCreateOpen(false)
          void load().then(() => setSelected({ kind: "local", id }))
        }}
      />
    </div>
  )
}

/* ── section header — a static label row above each card group (never
 * interactive, so it can't be mistaken for a card) ──────────────────── */

function CardSection({
  icon,
  label,
  count,
  children,
}: {
  icon: ReactNode
  label: string
  count: number
  children: ReactNode
}) {
  return (
    <section>
      <div className="mb-2 flex items-center gap-1.5 px-0.5 text-[0.7rem] font-medium uppercase tracking-wide text-muted-foreground">
        {icon}
        <span>{label}</span>
        <span className="text-muted-foreground/60">· {count}</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3">
        {children}
      </div>
    </section>
  )
}

/* ── detail — the editable package view + its dialogs ────────────────── */

function MyPackageDetail({
  id,
  meta,
  linkedDraft,
  onBack,
  onNeedAuth,
}: {
  id: string
  meta?: HubPackage
  /** draft name when this repo is a draft's published copy — the
   *  published view renders read-only; the draft is the working copy
   *  and republishing it is the only commit path */
  linkedDraft?: string
  onBack: () => void
  onNeedAuth: () => void
}) {
  const [refreshKey, setRefreshKey] = useState(0)
  const [publishOpen, setPublishOpen] = useState(false)
  const [metaOpen, setMetaOpen] = useState(false)
  const [editorFor, setEditorFor] = useState<HubNodeSpec | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const refresh = () => setRefreshKey((k) => k + 1)

  const importNodes = async (nodes: unknown[]): Promise<string | null> => {
    // Batch first — one commit for the whole import; hubs that predate
    // /nodes/batch 404 → per-node fallback.
    try {
      await api.hubRepoSub(id, "nodes/batch", "POST", { nodes })
      return null
    } catch (e) {
      const status = (e as { status?: number })?.status
      if (status !== 404 && status !== 405) {
        return "node import failed"
      }
    }
    let failed = 0
    for (const n of nodes) {
      try {
        await api.hubRepoSub(id, "nodes", "POST", n)
      } catch {
        failed += 1
      }
    }
    return failed > 0 ? `${failed} of ${nodes.length} nodes failed to import` : null
  }

  return (
    <div className="flex h-full flex-col">
      {linkedDraft && (
        <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          <Lock className="h-3.5 w-3.5 shrink-0" />
          <span>
            Managed by draft <span className="font-mono">{linkedDraft}</span>
            {" — "}this published copy is read-only; commit changes from
            the draft and republish.
          </span>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <PackageDetail
          id={id}
          meta={meta}
          onBack={onBack}
          onNeedAuth={onNeedAuth}
          refreshKey={refreshKey}
          actions={
            linkedDraft
              ? { editable: false }
              : {
                  editable: true,
                  onAddNode: () => {
                    setEditorFor(null)
                    setEditorOpen(true)
                  },
                  onEditNode: (n) => {
                    void (async () => {
                      try {
                        const d = await api.hubPackageSub<{
                          nodes: HubNodeSpec[]
                        }>(id, "nodes", { full: "1" })
                        const full = (d.nodes ?? []).find(
                          (x) =>
                            (x.node_id && x.node_id === n.node_id) ||
                            x.function_name === n.function_name,
                        )
                        setEditorFor(full ?? n)
                      } catch {
                        setEditorFor(n)
                      }
                      setEditorOpen(true)
                    })()
                  },
                  onEditMetadata: () => setMetaOpen(true),
                  onPublish: () => setPublishOpen(true),
                  onImportNodes: importNodes,
                }
          }
        />
      </div>
      {editorOpen && (
        <NodeEditorDialog
          id={id}
          node={editorFor}
          onClose={() => setEditorOpen(false)}
          onSaved={() => {
            setEditorOpen(false)
            refresh()
          }}
        />
      )}
      {publishOpen && (
        <PublishDialog
          id={id}
          latest={meta?.latest_version ?? null}
          onClose={() => setPublishOpen(false)}
          onPublished={() => {
            setPublishOpen(false)
            refresh()
          }}
        />
      )}
      {metaOpen && meta && (
        <EditMetadataDialog
          pkg={meta}
          onClose={() => setMetaOpen(false)}
          onSaved={() => {
            setMetaOpen(false)
            refresh()
          }}
        />
      )}
    </div>
  )
}

/* ── local draft card ───────────────────────────────────────────────── */

function LocalPackageCard({
  pkg,
  onOpen,
  onError,
  onChanged,
}: {
  pkg: LocalPackage
  onOpen: () => void
  onError: (m: string | null) => void
  onChanged: () => void
}) {
  const [busy, setBusy] = useState(false)
  const icon = useLocalIcon(pkg.has_icon ? pkg.name : null)

  const remove = async () => {
    if (
      !(await confirmDialog({
        title: `Delete local draft ${pkg.name}?`,
        description:
          "Nodes and docs are removed — anything already published stays on the hub.",
        confirmText: "Delete draft",
        destructive: true,
      }))
    )
      return
    setBusy(true)
    onError(null)
    try {
      await api.hubLocalDelete(pkg.name)
      onChanged()
    } catch (e) {
      onError(e instanceof ApiError ? e.message : "Delete failed")
    } finally {
      setBusy(false)
    }
  }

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
          <PackAvatar name={pkg.name} size={40} />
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
          {pkg.published_id ? (
            <Badge
              variant="secondary"
              className="shrink-0 text-[0.6rem]"
              title={`Published as ${pkg.published_id}`}
            >
              {pkg.published_id}
            </Badge>
          ) : (
            <Badge variant="outline" className="shrink-0 text-[0.6rem]">
              draft
            </Badge>
          )}
          {pkg.visibility === "private" && (
            <Badge
              variant="outline"
              className="shrink-0 gap-0.5 text-[0.6rem]"
              title="Publishes as private — only you can see it on the hub"
            >
              <Lock className="h-2.5 w-2.5" />
              private
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[0.65rem] text-muted-foreground">
          <span className="truncate font-mono">{pkg.name}</span>
          <span className="shrink-0">
            {pkg.node_count} node{pkg.node_count === 1 ? "" : "s"}
          </span>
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
      <div className="flex shrink-0 flex-col gap-1 opacity-0 transition-opacity group-hover:opacity-100">
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          title="Delete draft"
          aria-label={`Delete ${pkg.name}`}
          className="text-destructive hover:text-destructive"
          onClick={(e) => {
            e.stopPropagation()
            void remove()
          }}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Trash2 className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>
    </div>
  )
}

/* ── package card ────────────────────────────────────────────────────── */

function MyPackageCard({
  pkg,
  linkedDraft,
  onOpen,
  onError,
  onChanged,
}: {
  pkg: HubPackage
  /** draft name when this repo is a draft's published (read-only) copy */
  linkedDraft?: string
  onOpen: () => void
  onError: (m: string | null) => void
  onChanged: () => void
}) {
  const icon = useHubIcon(pkg.id)
  const [busy, setBusy] = useState(false)

  const toggleVisibility = async () => {
    setBusy(true)
    onError(null)
    try {
      await api.hubRepoSub(pkg.id, "visibility", "PATCH", {
        visibility: pkg.visibility === "public" ? "private" : "public",
      })
      onChanged()
    } catch (e) {
      onError(e instanceof ApiError ? e.message : "Update failed")
    } finally {
      setBusy(false)
    }
  }

  const deletePack = async () => {
    if (
      !(await confirmDialog({
        title: `Delete ${pkg.id} from the registry?`,
        description:
          "The git repo and all versions are removed. This cannot be undone.",
        confirmText: "Delete package",
        destructive: true,
      }))
    )
      return
    setBusy(true)
    onError(null)
    try {
      await api.hubRepo(pkg.id, "DELETE")
      onChanged()
    } catch (e) {
      onError(e instanceof ApiError ? e.message : "Delete failed")
    } finally {
      setBusy(false)
    }
  }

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
          {pkg.latest_version ? (
            <Badge variant="secondary" className="shrink-0 text-[0.6rem]">
              v{pkg.latest_version}
            </Badge>
          ) : (
            <span className="shrink-0 text-[0.65rem] text-muted-foreground">
              unpublished
            </span>
          )}
          {pkg.visibility === "private" && (
            <Badge
              variant="outline"
              className="shrink-0 gap-0.5 text-[0.6rem]"
            >
              <Lock className="h-2.5 w-2.5" />
              private
            </Badge>
          )}
          {linkedDraft && (
            <Badge
              variant="secondary"
              className="shrink-0 text-[0.6rem]"
              title={`Read-only copy — changes are committed from the '${linkedDraft}' draft and republished`}
            >
              from draft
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
      {/* hover-reveal manage actions — same affordance as Browse's
       *  quick-install, but for owner operations */}
      <div className="flex shrink-0 flex-col gap-1 opacity-0 transition-opacity group-hover:opacity-100">
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          title={`Make ${pkg.visibility === "public" ? "private" : "public"}`}
          aria-label={`Toggle visibility of ${pkg.name}`}
          onClick={(e) => {
            e.stopPropagation()
            void toggleVisibility()
          }}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5" />
          )}
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          title="Delete package"
          aria-label={`Delete ${pkg.name}`}
          className="text-destructive hover:text-destructive"
          onClick={(e) => {
            e.stopPropagation()
            void deletePack()
          }}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  )
}

/* ── dialogs ─────────────────────────────────────────────────────────── */

function CreateDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  onCreated: (id: string) => void
}) {
  const [name, setName] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [description, setDescription] = useState("")
  const [license, setLicense] = useState("")
  const [tags, setTags] = useState("")
  const [isPrivate, setIsPrivate] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const create = async () => {
    if (!name.trim()) return
    setBusy(true)
    setError(null)
    try {
      const p = await api.hubLocalCreate({
        name: name.trim(),
        display_name: displayName.trim(),
        description: description.trim(),
        license: license.trim(),
        tags: tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
        visibility: isPrivate ? "private" : "public",
      })
      onCreated(p.name)
      setName("")
      setDisplayName("")
      setDescription("")
      setLicense("")
      setTags("")
      setIsPrivate(false)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Create failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New package</DialogTitle>
          <DialogDescription>
            Creates a local draft — no sign-in needed. Add nodes and docs,
            install it into your palette, then Publish to push it to the
            registry when you're ready.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pkg-name" className="text-xs">
                Name
              </Label>
              <Input
                id="pkg-name"
                placeholder="my-tools"
                autoFocus
                className="h-8 font-mono text-xs"
                value={name}
                onChange={(e) =>
                  setName(
                    e.target.value
                      .replace(/[^a-z0-9-_]/gi, "-")
                      .toLowerCase(),
                  )
                }
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pkg-display" className="text-xs">
                Display name
              </Label>
              <Input
                id="pkg-display"
                placeholder="My Tools"
                className="h-8 text-xs"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pkg-desc" className="text-xs">
              Description
            </Label>
            <Textarea
              id="pkg-desc"
              rows={2}
              className="text-xs"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pkg-license" className="text-xs">
                License
              </Label>
              <Input
                id="pkg-license"
                placeholder="MIT"
                className="h-8 text-xs"
                value={license}
                onChange={(e) => setLicense(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pkg-tags" className="text-xs">
                Tags (comma-separated)
              </Label>
              <Input
                id="pkg-tags"
                placeholder="genomics, qc"
                className="h-8 text-xs"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={isPrivate}
              onChange={(e) => setIsPrivate(e.target.checked)}
            />
            Private when published — only you can see it on the hub
          </label>
          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className="gap-1 text-xs"
              disabled={busy || !name.trim()}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Create package
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function PublishDialog({
  id,
  latest,
  onClose,
  onPublished,
}: {
  id: string
  latest: string | null
  onClose: () => void
  onPublished: () => void
}) {
  // suggest the next patch version, Bio-style
  const suggested = (() => {
    if (!latest) return "1.0.0"
    const parts = latest.split(".").map(Number)
    if (parts.length === 3 && parts.every((n) => !isNaN(n))) {
      parts[2] += 1
      return parts.join(".")
    }
    return ""
  })()
  const [version, setVersion] = useState(suggested)
  const [changelog, setChangelog] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const publish = async () => {
    if (!/^\d+\.\d+\.\d+$/.test(version.trim())) {
      setError("Version must be semver (e.g. 1.2.0)")
      return
    }
    setBusy(true)
    setError(null)
    try {
      await api.hubRepoSub(id, "publish", "POST", {
        version: version.trim(),
        changelog,
      })
      bustBrowseCache()
      onPublished()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Publish failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Publish {id}</DialogTitle>
          <DialogDescription>
            Tags the working branch as v{version || "X.Y.Z"} — immutable
            once published, installable by anyone who can see the package.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void publish()
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pub-version" className="text-xs">
              Version (semver)
            </Label>
            <Input
              id="pub-version"
              placeholder={latest ? `${latest} →` : "1.0.0"}
              autoFocus
              className="h-8 font-mono text-xs"
              value={version}
              onChange={(e) => setVersion(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pub-notes" className="text-xs">
              Changelog
            </Label>
            <Textarea
              id="pub-notes"
              rows={4}
              className="text-xs"
              placeholder="What changed in this release…"
              value={changelog}
              onChange={(e) => setChangelog(e.target.value)}
            />
          </div>
          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className="gap-1 text-xs"
              disabled={busy || !version.trim()}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Publish
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function EditMetadataDialog({
  pkg,
  onClose,
  onSaved,
}: {
  pkg: HubPackage
  onClose: () => void
  onSaved: () => void
}) {
  const [displayName, setDisplayName] = useState(pkg.display_name)
  const [description, setDescription] = useState(pkg.description)
  const [license, setLicense] = useState(pkg.license)
  const [tags, setTags] = useState(pkg.tags.join(", "))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.hubRepoSub(pkg.id, "manifest", "PATCH", {
        display_name: displayName.trim(),
        description: description.trim(),
        license: license.trim(),
        tags: tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      })
      onSaved()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Save failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Edit {pkg.name}</DialogTitle>
          <DialogDescription>
            Updates the package manifest — committed to the repo history.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="em-name" className="text-xs">
              Display name
            </Label>
            <Input
              id="em-name"
              className="h-8 text-xs"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="em-desc" className="text-xs">
              Description
            </Label>
            <Textarea
              id="em-desc"
              rows={3}
              className="text-xs"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="em-license" className="text-xs">
                License
              </Label>
              <Input
                id="em-license"
                className="h-8 text-xs"
                value={license}
                onChange={(e) => setLicense(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="em-tags" className="text-xs">
                Tags (comma-separated)
              </Label>
              <Input
                id="em-tags"
                className="h-8 text-xs"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
              />
            </div>
          </div>
          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className="gap-1 text-xs"
              disabled={busy}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
