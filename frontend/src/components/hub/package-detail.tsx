/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useRef, useState } from "react"
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Download,
  FileText,
  FolderTree,
  GitBranch,
  ImageIcon,
  Loader2,
  Package,
  RefreshCw,
  Save,
  ScrollText,
  Square,
  Terminal,
  XCircle,
  Edit3,
  ListChecks,
  Plus,
  Check,
  Trash2,
  Upload,
  GitCommit,
} from "lucide-react"
import {
  api,
  ApiError,
  type HubNodeSpec,
  type HubPackage,
  type HubPackageDetail,
  type HubVersion,
  type HubInstallResult,
  type NodePackReport,
} from "@/lib/api"
import { useHub } from "@/stores/hub"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { DocMarkdown } from "@/components/chat/markdown"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { NodeCard } from "./node-card"
import { FileTree } from "./file-tree"
import { InstallResultDialog } from "./install-result"
import { IconPickerDialog } from "./icon-picker"
import { PackAvatar, packAvatarSeed } from "@/lib/avatar"
import { OwnerLink } from "./owner-link"
import { HubError, HubLoading } from "./states"
import { useHubIcon } from "./use-hub-icon"
import { useInstalls, taskPhase, type InstallTask } from "@/stores/installs"
import { cn } from "@/lib/utils"
import { confirmDialog } from "@/lib/confirm"

/* Package detail — the full Bio-style view shared by Browse (read-only +
 * install) and My Packages (editable: readme/install.sh/nodes/publish).
 *
 * Versions map to git refs: "HEAD" is the working branch (editable),
 * "vX.Y.Z" a published tag (read-only). Content panes refetch per ref. */

type DetailTab = "readme" | "nodes" | "install" | "files"

export interface DetailActions {
  /** editable mode handlers — undefined renders the read-only view */
  editable?: boolean
  onAddNode?: () => void
  onEditNode?: (node: HubNodeSpec) => void
  onEditMetadata?: () => void
  onPublish?: () => void
  onImportNodes?: (nodes: unknown[]) => Promise<string | null>
}

export function PackageDetail({
  id,
  meta,
  onBack,
  onNeedAuth,
  actions,
  refreshKey = 0,
}: {
  id: string
  meta?: HubPackage
  onBack: () => void
  onNeedAuth: () => void
  actions?: DetailActions
  /** bump to force refetch after an external mutation (publish, save) */
  refreshKey?: number
}) {
  const installed = useHub((s) => s.installed)
  const refreshInstalled = useHub((s) => s.refreshInstalled)
  const [detail, setDetail] = useState<HubPackageDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ref, setRef] = useState<string>("HEAD")
  const task = useInstalls((s) =>
    s.items.find((t) => t.key === `hub:${id}`),
  )
  const installing = task?.status === "running"
  const [installResult, setInstallResult] =
    useState<HubInstallResult | null>(null)
  const [installError, setInstallError] = useState<string | null>(null)

  const editable = !!actions?.editable
  const isHead = ref === "HEAD"

  const load = useCallback(async () => {
    setError(null)
    try {
      const d = await api.hubPackage(id)
      setDetail(d)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn't load package")
    }
  }, [id])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const install = async (nodesOnly = false) => {
    setInstallError(null)
    const { result, error } = await useInstalls.getState().install({
      key: `hub:${id}`,
      packId: id,
      label: id,
      kind: "hub",
      version: detail?.latest_version ?? undefined,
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

  const validation = detail?.validation ?? null
  const healthy = validation?.healthy ?? null
  const total = validation?.total ?? null
  const isInstalled = installed.some((p) => p.id === id)

  // "unpublished" — HEAD has never been tagged, or moved past latest tag.
  // The hub's versions list carries each tag's commit; history's tip is
  // HEAD's sha — compared lazily by the banner below via history fetch.
  const published = detail?.versions ?? []

  return (
    <div className="flex h-full flex-col">
      {/* ── top bar: back + refresh ── */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          className="gap-1 text-xs"
          onClick={onBack}
          aria-label="Back to packages"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back
        </Button>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => void load()}
            aria-label="Refresh package"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {error ? (
          <HubError message={error} onRetry={() => void load()} />
        ) : !detail ? (
          <HubLoading label="Loading package…" />
        ) : (
          <div className="flex flex-col gap-4 p-4">
            {/* ── unpublished-changes banner (editable + HEAD) ── */}
            {editable && isHead && (
              <UnpublishedBanner id={id} versions={published} />
            )}

            {/* ── header card ── */}
            <PackageHeader
              id={id}
              detail={detail}
              meta={meta}
              healthy={healthy}
              total={total}
              isInstalled={isInstalled}
              installing={installing}
              task={task}
              phase={task?.status === "running" ? taskPhase(task) : null}
              onInstall={(nodesOnly) => void install(nodesOnly)}
              editable={editable && isHead}
              onPublish={actions?.onPublish}
              onEditMetadata={actions?.onEditMetadata}
              onIconChanged={() => void load()}
            />

            {installError && (
              <div
                className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                role="alert"
              >
                <XCircle className="h-3.5 w-3.5 shrink-0" />
                {installError}
              </div>
            )}

            {/* ── versions sidebar + ref-aware content ── */}
            <div className="flex items-stretch">
              <aside className="w-52 shrink-0 border-r border-border pr-4">
                <VersionList
                  versions={published}
                  head={{
                    nodeCount:
                      detail.node_count ?? detail.nodes?.length ?? 0,
                    editable,
                  }}
                  selected={ref}
                  onSelect={setRef}
                />
              </aside>
              <div className="min-w-0 flex-1 pl-4">
                <DetailContent
                  id={id}
                  ref_={ref}
                  isHead={isHead}
                  editable={editable}
                  detail={detail}
                  actions={actions}
                  onChanged={() => void load()}
                />
              </div>
            </div>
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

/* ── unpublished banner: HEAD moved past the latest tag? ─────────────── */

function UnpublishedBanner({
  id,
  versions,
}: {
  id: string
  versions: HubVersion[]
}) {
  const [dirty, setDirty] = useState<boolean | null>(null)
  useEffect(() => {
    let dead = false
    if (versions.length === 0) {
      setDirty(true)
      return
    }
    const latestTag = versions[0]?.commit_sha
    api
      .hubPackageSub<{ commits: { sha: string }[] }>(id, "history", {
        limit: "1",
      })
      .then((r) => {
        if (dead) return
        const head = r.commits?.[0]?.sha
        setDirty(latestTag ? head !== latestTag : true)
      })
      .catch(() => {
        if (!dead) setDirty(null)
      })
    return () => {
      dead = true
    }
  }, [id, versions])

  if (dirty !== true) return null
  return (
    <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
      <span className="font-medium">
        Working branch —{" "}
        {versions.length === 0
          ? "nothing published yet. Publish a version to freeze a release."
          : "changes since the latest published version."}
      </span>
    </div>
  )
}

/* ── header card ─────────────────────────────────────────────────────── */

function PackageHeader({
  id,
  detail,
  meta,
  healthy,
  total,
  isInstalled,
  installing,
  task,
  phase,
  onInstall,
  editable,
  onPublish,
  onEditMetadata,
  onIconChanged,
}: {
  id: string
  detail: HubPackageDetail
  meta?: HubPackage
  healthy: number | null
  total: number | null
  isInstalled: boolean
  installing: boolean
  task?: InstallTask
  phase?: string | null
  onInstall: (nodesOnly?: boolean) => void
  editable: boolean
  onPublish?: () => void
  onEditMetadata?: () => void
  onIconChanged: () => void
}) {
  const [iconBust, setIconBust] = useState(0)
  const icon = useHubIcon(id, iconBust)
  const [uploading, setUploading] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)

  const putIcon = async (b64: string, ext: string, label: string) => {
    await api.hubRepoSub(
      id,
      "file",
      "PUT",
      { content_b64: b64, message: `icon: ${label}` },
      { path: `icon.${ext}` },
    )
    setIconBust((v) => v + 1)
    onIconChanged()
  }

  const uploadIcon = async (file: File) => {
    if (file.size > 2 * 1024 * 1024) return
    setUploading(true)
    try {
      const buf = await file.arrayBuffer()
      let bin = ""
      new Uint8Array(buf).forEach((b) => (bin += String.fromCharCode(b)))
      await putIcon(btoa(bin), file.name.split(".").pop() || "png", file.name)
      setPickerOpen(false)
    } catch {
      /* surfaced via the next refresh; a failed icon never blocks the page */
    } finally {
      setUploading(false)
    }
  }

  const pickGenerated = async (svg: string) => {
    setUploading(true)
    try {
      await putIcon(btoa(svg), "svg", "generated avatar")
      setPickerOpen(false)
    } catch {
      /* same as uploads — a failed write just doesn't refresh the icon */
    } finally {
      setUploading(false)
    }
  }

  const display = detail.display_name || meta?.display_name || detail.name

  return (
    /* flat header, not a card — Bio's detail page keeps the package
     * identity bare and reserves borders for the versions + content
     * panels below */
    <div className="flex items-start gap-3.5 px-1">
      <div className="group/icon relative shrink-0">
        <div className="flex h-14 w-14 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-primary/10">
          {icon ? (
            <img
              src={icon}
              alt={display}
              className="h-full w-full object-cover"
            />
          ) : (
            <PackAvatar name={packAvatarSeed(id)} size={56} />
          )}
        </div>
        {editable && (
          <>
            <button
              onClick={() => setPickerOpen(true)}
              disabled={uploading}
              className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/50 opacity-0 transition-opacity group-hover/icon:opacity-100"
              title="Change icon"
            >
              {uploading ? (
                <Loader2 className="h-4 w-4 animate-spin text-white" />
              ) : (
                <ImageIcon className="h-4 w-4 text-white" />
              )}
            </button>
            <IconPickerDialog
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              seed={detail.name || packAvatarSeed(id)}
              busy={uploading}
              onPick={pickGenerated}
              onUpload={uploadIcon}
            />
          </>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <h2 className="truncate text-base font-semibold">{display}</h2>
          {detail.latest_version && (
            <Badge variant="secondary">v{detail.latest_version}</Badge>
          )}
          {detail.visibility === "private" && (
            <Badge variant="outline">private</Badge>
          )}
          {healthy !== null && total !== null && (
            <Badge
              variant={healthy === total ? "secondary" : "destructive"}
              title={`${healthy}/${total} nodes pass validation`}
            >
              {healthy === total ? (
                <CheckCircle2 className="h-3 w-3" />
              ) : (
                <XCircle className="h-3 w-3" />
              )}
              {healthy}/{total} valid
            </Badge>
          )}
        </div>
        <p className="mt-0.5 flex items-center font-mono text-[0.7rem] text-muted-foreground">
          <OwnerLink
            owner={detail.owner}
            avatarUrl={detail.owner_avatar}
            className="font-mono text-[0.7rem]"
          />
          <span className="truncate text-muted-foreground/70">
            /{detail.name}
          </span>
        </p>
        {detail.description && (
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            {detail.description}
          </p>
        )}
        <div className="mt-2 flex items-center gap-3 text-[0.65rem] text-muted-foreground">
          <span>{detail.author ?? detail.owner}</span>
          {detail.license && <span>{detail.license}</span>}
          {(detail.download_count ?? meta?.download_count ?? 0) > 0 && (
            <span>
              {detail.download_count ?? meta?.download_count} downloads
            </span>
          )}
          {detail.pushed_at && (
            <span className="flex items-center gap-1">
              <GitCommit className="h-3 w-3" />
              {new Date(detail.pushed_at).toLocaleDateString()}
            </span>
          )}
        </div>
        {Array.isArray(detail.tags) && detail.tags.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {detail.tags
              .filter((t): t is string => typeof t === "string")
              .map((t) => (
                <Badge key={t} variant="outline" className="text-[0.6rem]">
                  {t}
                </Badge>
              ))}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {editable && onEditMetadata && (
          <Button
            variant="outline"
            size="sm"
            className="gap-1 text-xs"
            onClick={onEditMetadata}
          >
            <Edit3 className="h-3.5 w-3.5" />
            Edit
          </Button>
        )}
        <div className="flex items-center">
          <Button
            variant="outline"
            size="sm"
            className={cn(
              "gap-1 text-xs",
              !isInstalled && !installing && "rounded-r-none",
            )}
            onClick={() => onInstall()}
            disabled={installing || isInstalled}
            title="Install this package's nodes into your palette"
          >
            {installing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : isInstalled ? (
              <CheckCircle2 className="h-3.5 w-3.5" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            {isInstalled
              ? "Installed"
              : installing
                ? (phase ?? "Installing…")
                : "Install"}
          </Button>
          {!isInstalled && !installing && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="rounded-l-none border-l-0 px-1.5"
                  title="Install options"
                  aria-label="Install options"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => onInstall(true)}>
                  <div className="flex flex-col">
                    <span>Install nodes only</span>
                    <span className="text-[0.65rem] text-muted-foreground">
                      Skip environment setup and install.sh
                    </span>
                  </div>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        {task && (
          <Button
            variant="ghost"
            size="sm"
            className="gap-1 text-xs"
            title="Show install logs"
            onClick={() => useInstalls.getState().setOpen(task.key, true)}
          >
            <ScrollText className="h-3.5 w-3.5" />
            Logs
          </Button>
        )}
        {installing && task && (
          <Button
            variant="ghost"
            size="icon-sm"
            title="Stop install"
            className="text-muted-foreground hover:text-destructive"
            onClick={() => void useInstalls.getState().cancel(task.key)}
          >
            <Square className="h-3 w-3" />
          </Button>
        )}
        {editable && onPublish && (
          <Button size="sm" className="gap-1 text-xs" onClick={onPublish}>
            <GitBranch className="h-3.5 w-3.5" />
            Publish
          </Button>
        )}
      </div>
    </div>
  )
}

/* ── versions — a left aside listing the working branch + published
 * tags; every pane refetches against the selected ref ─────────────── */

function VersionList({
  versions,
  head,
  selected,
  onSelect,
}: {
  versions: HubVersion[]
  head: { nodeCount: number; editable: boolean }
  selected: string
  onSelect: (ref: string) => void
}) {
  const row = (active: boolean) =>
    cn(
      "flex w-full flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left transition-colors",
      active
        ? "border-primary bg-primary/10"
        : "border-border bg-card hover:border-primary/40",
    )

  return (
    <div
      className="flex flex-col rounded-lg border border-border bg-card"
      role="tablist"
      aria-label="Package versions"
      aria-orientation="vertical"
    >
      <div className="flex h-10 items-center gap-1.5 border-b border-border px-3 text-xs font-medium">
        <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
        Versions
        <Badge variant="secondary" className="ml-auto text-[0.6rem]">
          {versions.length}
        </Badge>
      </div>
      <div className="flex flex-col gap-1.5 p-2">
      {/* the working branch — HEAD; editable in My Packages */}
      <button
        role="tab"
        aria-selected={selected === "HEAD"}
        onClick={() => onSelect("HEAD")}
        className={row(selected === "HEAD")}
      >
        <span className="flex w-full items-center gap-1.5 font-mono text-[0.7rem] font-medium">
          <Edit3 className="h-3 w-3 shrink-0 text-blue-500" />
          <span>
            {head.editable ? "main" : "latest"}
          </span>
          <span className="min-w-0 flex-1 truncate text-[0.65rem] font-normal text-muted-foreground">
            {head.editable ? "working" : "HEAD"}
          </span>
          <Badge variant="outline" className="text-[0.6rem]">
            {head.nodeCount}
          </Badge>
        </span>
      </button>
      {versions.map((v) => (
        <button
          key={v.version}
          role="tab"
          aria-selected={selected === `v${v.version}`}
          onClick={() => onSelect(`v${v.version}`)}
          className={row(selected === `v${v.version}`)}
          title={v.changelog}
        >
          <span className="flex w-full items-center gap-1.5 font-mono text-[0.7rem] font-medium">
            <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
            <span>v{v.version}</span>
            {v.changelog && (
              <span className="min-w-0 flex-1 truncate text-[0.65rem] font-normal text-muted-foreground">
                {v.changelog}
              </span>
            )}
          </span>
        </button>
      ))}
      {versions.length === 0 && (
        <span className="px-1 text-[0.65rem] text-muted-foreground">
          No published versions
        </span>
      )}
      </div>
    </div>
  )
}

/* ── content tabs — all ref-aware ────────────────────────────────────── */

function DetailContent({
  id,
  ref_,
  isHead,
  editable,
  detail,
  actions,
  onChanged,
}: {
  id: string
  ref_: string
  isHead: boolean
  editable: boolean
  detail: HubPackageDetail
  actions?: DetailActions
  onChanged: () => void
}) {
  const [tab, setTab] = useState<DetailTab>("readme")
  const refParam = isHead ? undefined : ref_

  return (
    <div className="flex min-w-0 flex-1 flex-col rounded-lg border border-border bg-card">
      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as DetailTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex h-10 items-center justify-between border-b border-border bg-muted/30 px-3">
          <TabsList className="h-7 gap-1 border-0 bg-transparent p-0">
            <TabsTrigger value="readme" className="h-6 gap-1 px-2 text-xs">
              <FileText className="h-3 w-3" /> README
            </TabsTrigger>
            <TabsTrigger value="nodes" className="h-6 gap-1 px-2 text-xs">
              <Package className="h-3 w-3" /> Nodes
              <Badge variant="secondary" className="ml-1 text-[0.6rem]">
                {detail.node_count ?? detail.nodes?.length ?? 0}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="install" className="h-6 gap-1 px-2 text-xs">
              <Terminal className="h-3 w-3" /> install.sh
            </TabsTrigger>
            <TabsTrigger value="files" className="h-6 gap-1 px-2 text-xs">
              <FolderTree className="h-3 w-3" /> Files
            </TabsTrigger>
          </TabsList>
          <span className="font-mono text-[0.65rem] text-muted-foreground">
            {isHead ? (editable ? "main (working)" : "HEAD") : ref_}
          </span>
        </div>

        <TabsContent value="readme" className="mt-0">
          <ReadmePane
            id={id}
            refParam={refParam}
            editable={editable && isHead}
            onSaved={onChanged}
          />
        </TabsContent>
        <TabsContent value="nodes" className="mt-0">
          <NodesPane
            id={id}
            refParam={refParam}
            editable={editable && isHead}
            actions={actions}
            validation={isHead ? detail.validation : null}
            onChanged={onChanged}
          />
        </TabsContent>
        <TabsContent value="install" className="mt-0">
          <InstallShPane
            id={id}
            refParam={refParam}
            editable={editable && isHead}
            onSaved={onChanged}
          />
        </TabsContent>
        <TabsContent value="files" className="mt-0">
          <div className="min-h-80">
            <FileTree id={id} ref={refParam} />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  )
}

/* ── README pane — view or edit (write/preview) ─────────────────────── */

function ReadmePane({
  id,
  refParam,
  editable,
  onSaved,
}: {
  id: string
  refParam?: string
  editable: boolean
  onSaved: () => void
}) {
  const [readme, setReadme] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [editing, setEditing] = useState(false)
  const [mode, setMode] = useState<"write" | "preview">("write")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let dead = false
    setReadme(null)
    setEditing(false)
    api
      .hubPackageSub<{ readme: string }>(id, "readme",
        refParam ? { ref: refParam } : undefined)
      .then((r) => {
        if (!dead) setReadme(r.readme ?? "")
      })
      .catch(() => {
        if (!dead) setReadme("")
      })
    return () => {
      dead = true
    }
  }, [id, refParam])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.hubRepoSub(id, "readme", "PUT", { content: draft })
      setReadme(draft)
      setEditing(false)
      onSaved()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Save failed")
    } finally {
      setSaving(false)
    }
  }

  if (readme === null) return <HubLoading label="Loading README…" />

  if (editing) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <div className="flex items-center gap-1 border-b border-border pb-1">
          {(["write", "preview"] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs capitalize transition-colors",
                mode === m
                  ? "bg-muted font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {m}
            </button>
          ))}
        </div>
        {mode === "write" ? (
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="# Package title&#10;&#10;Write your README markdown here…"
            className="min-h-72 resize-y font-mono text-xs"
            autoFocus
            aria-label="README editor"
          />
        ) : draft.trim() ? (
          <div className="min-h-48 rounded-md border border-border p-3">
            <DocMarkdown text={draft} />
          </div>
        ) : (
          <div className="flex min-h-48 items-center justify-center rounded-md border border-border">
            <span className="text-xs text-muted-foreground">
              Nothing to preview yet.
            </span>
          </div>
        )}
        <div className="flex items-center justify-between">
          <span className="text-[0.65rem] text-muted-foreground">
            Markdown · {draft.length} chars
          </span>
          <div className="flex items-center gap-2">
            {error && (
              <span className="text-xs text-destructive" role="alert">
                {error}
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              className="text-xs"
              onClick={() => {
                setEditing(false)
                setError(null)
              }}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className="gap-1 text-xs"
              onClick={() => void save()}
              disabled={saving}
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              Save
            </Button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="p-4">
      {readme.trim() ? (
        <div className="group/readme relative">
          <DocMarkdown text={readme} />
          {editable && (
            <button
              onClick={() => {
                setDraft(readme)
                setMode("write")
                setEditing(true)
              }}
              className="absolute right-0 top-0 flex h-6 w-6 items-center justify-center rounded-md border border-border bg-background/80 opacity-0 shadow-sm transition-opacity hover:bg-accent group-hover/readme:opacity-100"
              title="Edit README"
            >
              <Edit3 className="h-3 w-3" />
            </button>
          )}
        </div>
      ) : editable ? (
        <div className="py-8 text-center">
          <FileText className="mx-auto mb-2 h-6 w-6 text-muted-foreground opacity-50" />
          <p className="mb-3 text-[0.7rem] text-muted-foreground">
            No README yet.
          </p>
          <Button
            variant="outline"
            size="sm"
            className="gap-1 text-xs"
            onClick={() => {
              setDraft("")
              setMode("write")
              setEditing(true)
            }}
          >
            <Edit3 className="h-3.5 w-3.5" /> Add README
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          No README for this {refParam ? "version" : "package"}.
        </p>
      )}
    </div>
  )
}

/* ── install.sh pane — read-only for guests, editable for owners ────── */

function InstallShPane({
  id,
  refParam,
  editable,
  onSaved,
}: {
  id: string
  refParam?: string
  editable: boolean
  onSaved: () => void
}) {
  const [script, setScript] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let dead = false
    setScript(null)
    setEditing(false)
    api
      .hubPackageSub<{ content?: string }>(id, "file", {
        path: "files/install.sh",
        ...(refParam ? { ref: refParam } : {}),
      })
      .then((r) => {
        if (!dead) setScript(r.content ?? "")
      })
      .catch(() => {
        if (!dead) setScript("")
      })
    return () => {
      dead = true
    }
  }, [id, refParam])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.hubRepoSub(
        id,
        "file",
        "PUT",
        { content: draft, message: "Update install.sh" },
        { path: "install.sh" },
      )
      setScript(draft)
      setEditing(false)
      onSaved()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-[0.7rem] text-muted-foreground">
          <Terminal className="h-3 w-3" />
          <span>
            {editable
              ? "Environment setup script — runs as a tracked job at install when no `environment` is declared"
              : "Runs as a tracked job at install (packs with a declared `environment` provision from that instead)"}
          </span>
        </div>
        {editable &&
          (editing ? (
            <div className="flex items-center gap-1">
              {error && (
                <span className="mr-1 text-xs text-destructive" role="alert">
                  {error}
                </span>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="text-xs"
                onClick={() => {
                  setEditing(false)
                  setError(null)
                }}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                className="gap-1 text-xs"
                onClick={() => void save()}
                disabled={saving}
              >
                {saving ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Save className="h-3 w-3" />
                )}
                Save
              </Button>
            </div>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="gap-1 text-xs"
              onClick={() => {
                setDraft(script ?? "")
                setEditing(true)
              }}
            >
              <Edit3 className="h-3 w-3" /> Edit
            </Button>
          ))}
      </div>
      {script === null ? (
        <HubLoading label="Loading install.sh…" />
      ) : editing ? (
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="min-h-72 resize-y font-mono text-xs"
          autoFocus
          aria-label="install.sh editor"
        />
      ) : (
        <pre className="min-h-48 rounded-md bg-muted/30 p-3 font-mono text-xs whitespace-pre-wrap">
          {script || "# install.sh not set"}
        </pre>
      )}
    </div>
  )
}

/* ── nodes pane — canvas-style cards + owner editing affordances ─────── */

function NodesPane({
  id,
  refParam,
  editable,
  actions,
  validation,
  onChanged,
}: {
  id: string
  refParam?: string
  editable: boolean
  actions?: DetailActions
  validation?: NodePackReport | null
  onChanged: () => void
}) {
  const [nodes, setNodes] = useState<HubNodeSpec[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)
  const importRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)

  const load = useCallback(async () => {
    setError(null)
    try {
      // Metadata only — source blobs made My Packages unusably slow on
      // EFS. Editor fetches full=1 for the one node being edited.
      const d = await api.hubPackageSub<{ nodes: HubNodeSpec[] }>(
        id,
        "nodes",
        { ...(refParam ? { ref: refParam } : {}) },
      )
      // registry payload is untrusted — degrade rather than crash on a
      // malformed `nodes` field
      setNodes(
        Array.isArray(d.nodes)
          ? d.nodes.filter((n) => n !== null && typeof n === "object")
          : [],
      )
    } catch {
      setError("Couldn't load nodes")
      setNodes([])
    }
  }, [id, refParam, editable])

  useEffect(() => {
    setNodes(null)
    setSelecting(false)
    setSelected(new Set())
    void load()
  }, [load])

  const issuesFor = (n: HubNodeSpec) => {
    // validation may be `{}` — repos saved via REST have no stored
    // post-push report, so `nodes`/`issues` can be missing entirely
    const report = (Array.isArray(validation?.nodes) ? validation.nodes : []).find(
      (r) => r.node_id === n.node_id || r.function_name === n.function_name,
    )
    return Array.isArray(report?.issues) ? report.issues : []
  }

  const batchDelete = async () => {
    if (selected.size === 0) return
    if (
      !(await confirmDialog({
        title: `Delete ${selected.size} node(s) from this package?`,
        description: "This cannot be undone.",
        confirmText: "Delete",
        destructive: true,
      }))
    )
      return
    setDeleting(true)
    try {
      for (const fn of selected) {
        await api.hubRepoSub(id, `nodes/${encodeURIComponent(fn)}`, "DELETE")
      }
      setSelecting(false)
      setSelected(new Set())
      onChanged()
      void load()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Delete failed")
    } finally {
      setDeleting(false)
    }
  }

  const importNodes = async (file: File) => {
    if (!actions?.onImportNodes) return
    setImporting(true)
    setError(null)
    try {
      const parsed = JSON.parse(await file.text())
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.nodes)
          ? parsed.nodes
          : [parsed]
      const msg = await actions.onImportNodes(list)
      if (msg) setError(msg)
      onChanged()
      void load()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed")
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="flex flex-col">
      {editable && (
        <div className="flex items-center gap-1 border-b border-border px-3 py-1.5">
          {selecting ? (
            <>
              <Button
                variant="outline"
                size="sm"
                className="text-xs"
                onClick={() =>
                  setSelected(
                    new Set((nodes ?? []).map((n) => n.node_id || n.function_name)),
                  )
                }
              >
                All
              </Button>
              <Button
                variant="destructive"
                size="sm"
                className="gap-1 text-xs"
                onClick={() => void batchDelete()}
                disabled={selected.size === 0 || deleting}
              >
                {deleting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                Delete ({selected.size})
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="text-xs"
                onClick={() => {
                  setSelecting(false)
                  setSelected(new Set())
                }}
              >
                Done
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => void load()}
                aria-label="Refresh nodes"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="gap-1 text-xs"
                onClick={() => setSelecting(true)}
                title="Select multiple nodes"
              >
                <ListChecks className="h-3.5 w-3.5" /> Select
              </Button>
              {actions?.onAddNode && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1 text-xs"
                  onClick={actions.onAddNode}
                >
                  <Plus className="h-3.5 w-3.5" /> Add Node
                </Button>
              )}
              {actions?.onImportNodes && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-1 text-xs"
                    onClick={() => importRef.current?.click()}
                    disabled={importing}
                    title="Import nodes from a JSON file"
                  >
                    {importing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Upload className="h-3.5 w-3.5" />
                    )}
                    Import
                  </Button>
                  <input
                    ref={importRef}
                    type="file"
                    accept=".json,application/json"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0]
                      if (f) void importNodes(f)
                      e.target.value = ""
                    }}
                  />
                </>
              )}
            </>
          )}
        </div>
      )}

      {error && (
        <div className="px-4 pt-3">
          <HubError message={error} onRetry={() => void load()} />
        </div>
      )}

      <div className="p-4">
        {!nodes ? (
          <HubLoading label="Loading nodes…" />
        ) : nodes.length === 0 ? (
          <div className="py-8 text-center">
            <Package className="mx-auto mb-2 h-6 w-6 text-muted-foreground opacity-50" />
            <p className="text-[0.7rem] text-muted-foreground">
              {editable
                ? 'No nodes yet. Click "Add Node" to create one.'
                : "No nodes in this version."}
            </p>
          </div>
        ) : (
          <div className="grid auto-rows-fr grid-cols-[repeat(auto-fill,240px)] gap-4">
            {/* grid + auto-rows-fr: every card gets the same height — the
             * ports block anchors at the bottom of the tallest row */}
            {nodes.map((n) => {
              const isSel = selected.has(n.node_id || n.function_name)
              return (
                <div
                  key={n.node_id || n.function_name}
                  className={cn(
                    "group relative h-full rounded-lg",
                    selecting && "cursor-pointer",
                    selecting && isSel && "ring-2 ring-destructive",
                  )}
                  onClick={
                    selecting
                      ? () =>
                          setSelected((s) => {
                            const next = new Set(s)
                            const key = n.node_id || n.function_name
                            if (isSel) next.delete(key)
                            else next.add(key)
                            return next
                          })
                      : undefined
                  }
                >
                  <NodeCard node={n} issues={issuesFor(n)} className="h-full" />
                  {selecting ? (
                    <>
                      <div
                        className={cn(
                          "absolute inset-0 z-40 rounded-lg",
                          isSel && "bg-destructive/10",
                        )}
                      />
                      <div
                        className={cn(
                          "absolute right-1.5 top-1.5 z-50 flex h-5 w-5 items-center justify-center rounded-full border-2",
                          isSel
                            ? "border-destructive bg-destructive text-destructive-foreground"
                            : "border-muted-foreground/40 bg-background",
                        )}
                      >
                        {isSel && <Check className="h-3 w-3" />}
                      </div>
                    </>
                  ) : editable && actions?.onEditNode ? (
                    <button
                      onClick={() => actions.onEditNode?.(n)}
                      className="absolute right-1.5 top-1.5 z-50 flex h-6 w-6 items-center justify-center rounded-md border border-border bg-background/80 opacity-0 shadow-sm transition-opacity hover:bg-accent group-hover:opacity-100"
                      title="Edit node"
                    >
                      <Edit3 className="h-3 w-3" />
                    </button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
