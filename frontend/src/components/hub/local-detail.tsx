/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Edit3,
  GitBranch,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  Square,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import {
  api,
  ApiError,
  type HubInstallResult,
  type HubNodeSpec,
  type HubVersion,
  type NodePackIssue,
  type LocalPackageDetail as LocalDetail,
  type PackEnvironment,
} from "@/lib/api"
import { useHub } from "@/stores/hub"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { DocMarkdown } from "@/components/chat/markdown"
import {
  monaco,
  languageFor,
  defineSorceryTheme,
  sorceryThemeName,
} from "@/lib/monaco-setup"
import { codeFontSpec, useResolvedMode } from "@/lib/appearance"
import { cn } from "@/lib/utils"
import { confirmDialog } from "@/lib/confirm"
import { NodeCard } from "./node-card"
import { NodeEditorDialog } from "./node-editor"
import { InstallResultDialog } from "./install-result"
import { IconPickerDialog } from "./icon-picker"
import { PackAvatar } from "@/lib/avatar"
import { HubError, HubLoading } from "./states"
import { useInstalls, taskPhase } from "@/stores/installs"
import { useLocalIcon } from "./use-hub-icon"
import { toast } from "sonner"
import { usePublishes } from "@/stores/publishes"

/* Local draft detail — the same Bio-style surface as the cloud
 * PackageDetail minus the versions sidebar: a draft IS the working
 * branch. README/install.sh/nodes edit in place (no hub sign-in);
 * Install drops the nodes into the palette; Publish pushes the whole
 * draft to the registry — the only action that asks for sign-in. */

export function LocalPackageDetail({
  name,
  onBack,
  onNeedAuth,
  onPublished,
}: {
  name: string
  onBack: () => void
  onNeedAuth: () => void
  /** after a successful publish — parent opens the cloud package */
  onPublished: (cloudId: string) => void
}) {
  const signedIn = useHub((s) => s.status?.signed_in)
  const [detail, setDetail] = useState<LocalDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const publishTask = usePublishes((s) => s.tasks[name])
  const task = useInstalls((s) =>
    s.items.find((t) => t.key === `local:${name}`),
  )
  const installing = task?.status === "running"
  const phase = installing ? taskPhase(task!) : null
  const [installResult, setInstallResult] = useState<HubInstallResult | null>(
    null,
  )
  const [metaOpen, setMetaOpen] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [editorFor, setEditorFor] = useState<HubNodeSpec | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [published, setPublished] = useState<HubVersion[] | null>(null)
  const [iconBust, setIconBust] = useState(0)
  const icon = useLocalIcon(detail?.has_icon ? name : null, iconBust)
  const [iconUploading, setIconUploading] = useState(false)
  const [iconPickerOpen, setIconPickerOpen] = useState(false)

  const uploadIcon = async (file: File) => {
    if (file.size > 2 * 1024 * 1024) return
    setIconUploading(true)
    try {
      const buf = await file.arrayBuffer()
      let bin = ""
      new Uint8Array(buf).forEach((b) => (bin += String.fromCharCode(b)))
      await api.hubLocalSetIcon(name, btoa(bin), file.type || "image/png")
      setIconBust((v) => v + 1)
      setIconPickerOpen(false)
      void load()
    } catch {
      /* surfaced via the next refresh; a failed icon never blocks */
    } finally {
      setIconUploading(false)
    }
  }

  const pickGeneratedIcon = async (svg: string) => {
    setIconUploading(true)
    try {
      await api.hubLocalSetIcon(name, btoa(svg), "image/svg+xml")
      setIconBust((v) => v + 1)
      setIconPickerOpen(false)
      void load()
    } catch {
      /* same as uploads — a failed write just doesn't refresh the icon */
    } finally {
      setIconUploading(false)
    }
  }

  const load = useCallback(async () => {
    setError(null)
    try {
      const d = await api.hubLocalPackage(name)
      setDetail(d.package)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn't load package")
    }
  }, [name])

  useEffect(() => {
    void load()
  }, [load])

  /* Publish job lives in the store — if the dialog was closed mid-flight
   * we still settle here (toast already fired; navigate to cloud pack). */
  useEffect(() => {
    if (publishTask?.status !== "done" || !publishTask.result) return
    const cloudId = publishTask.result.id
    usePublishes.getState().clear(name)
    setPublishOpen(false)
    void load()
    onPublished(cloudId)
  }, [publishTask?.status, publishTask?.result, name, load, onPublished])

  /* published versions — the draft's cloud history, fetched lazily once
   * published_id is known; unreachable hub just leaves the draft row. */
  useEffect(() => {
    const pid = detail?.published_id
    if (!pid) {
      setPublished(null)
      return
    }
    let dead = false
    api
      .hubPackageSub<{ versions?: HubVersion[] }>(pid, "versions")
      .then((r) => {
        if (!dead) setPublished(r.versions ?? [])
      })
      .catch(() => {
        if (!dead) setPublished([])
      })
    return () => {
      dead = true
    }
  }, [detail?.published_id])

  const install = async () => {
    setActionError(null)
    const { result, error } = await useInstalls.getState().install({
      key: `local:${name}`,
      packId: `local:${name}`,
      label: name,
      kind: "local",
    })
    if (result) setInstallResult(result)
    else if (error) {
      setActionError(
        error instanceof ApiError ? error.message : "Install failed",
      )
    }
  }

  const publish = () => {
    if (!signedIn) {
      onNeedAuth()
      return
    }
    setPublishOpen(true)
  }

  const deleteNode = async (fn: string) => {
    if (
      !(await confirmDialog({
        title: `Remove node ${fn} from this draft?`,
        confirmText: "Remove",
        destructive: true,
      }))
    )
      return
    try {
      await api.hubLocalDeleteNode(name, fn)
      void load()
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : "Delete failed")
    }
  }



  return (
    <div className="flex h-full flex-col">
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
          <div className="flex flex-col gap-4 px-4 pb-4 pt-6">
            {publishTask?.status === "running" && (
              <div
                className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
                role="status"
              >
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span className="min-w-0 flex-1 font-medium">
                  {publishTask.message}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setPublishOpen(true)}
                >
                  Status
                </Button>
              </div>
            )}
            {/* ── flat header — local draft badge + actions ── */}
            <div className="flex items-start gap-4 pb-2">
              <div className="group/icon relative shrink-0">
                <div className="flex h-14 w-14 items-center justify-center overflow-hidden rounded-lg border border-border bg-primary/10">
                  {icon ? (
                    <img
                      src={icon}
                      alt={detail.display_name || detail.name}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <PackAvatar name={name} size={56} />
                  )}
                </div>
                <button
                  onClick={() => setIconPickerOpen(true)}
                  disabled={iconUploading}
                  className="absolute inset-0 flex items-center justify-center rounded-lg bg-black/50 opacity-0 transition-opacity group-hover/icon:opacity-100"
                  title="Change icon"
                >
                  {iconUploading ? (
                    <Loader2 className="h-4 w-4 animate-spin text-white" />
                  ) : (
                    <ImageIcon className="h-4 w-4 text-white" />
                  )}
                </button>
                <IconPickerDialog
                  open={iconPickerOpen}
                  onOpenChange={setIconPickerOpen}
                  seed={name}
                  busy={iconUploading}
                  onPick={pickGeneratedIcon}
                  onUpload={uploadIcon}
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg font-semibold">
                    {detail.display_name || detail.name}
                  </h1>
                  <Badge variant="outline" className="font-mono text-[0.65rem]">
                    draft
                  </Badge>
                  {detail.published_id && (
                    <Badge
                      variant="secondary"
                      className="font-mono text-[0.65rem]"
                      title={`Published as ${detail.published_id}`}
                    >
                      {detail.published_id}
                      {detail.latest_version && ` v${detail.latest_version}`}
                    </Badge>
                  )}
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-mono">{detail.name}</span>
                  <span>·</span>
                  <span>
                    {detail.node_count} node{detail.node_count === 1 ? "" : "s"}
                  </span>
                  <span>·</span>
                  <span>local draft — no sign-in needed</span>
                </div>
                {detail.description && (
                  <p className="mt-1.5 text-sm text-muted-foreground">
                    {detail.description}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5 text-xs"
                  onClick={() => setMetaOpen(true)}
                >
                  <Edit3 className="h-3.5 w-3.5" /> Edit
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5 text-xs"
                  onClick={() => void install()}
                  disabled={installing || detail.node_count === 0}
                >
                  {installing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  {installing ? (phase ?? "Installing…") : "Install"}
                </Button>
                {task && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="gap-1 text-xs"
                    title="Show install logs"
                    onClick={() =>
                      useInstalls.getState().setOpen(task.key, true)
                    }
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
                    onClick={() =>
                      void useInstalls.getState().cancel(task.key)
                    }
                  >
                    <Square className="h-3 w-3" />
                  </Button>
                )}
                <Button
                  size="sm"
                  className="gap-1.5 text-xs"
                  onClick={publish}
                  disabled={detail.node_count === 0}
                  title={
                    signedIn
                      ? "Push this draft to the registry and tag a version"
                      : "Sign in to Sorcery Hub to publish"
                  }
                >
                  <Upload className="h-3.5 w-3.5" />
                  {signedIn ? "Publish" : "Sign in to publish"}
                </Button>
              </div>
            </div>

            {actionError && (
              <div
                className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                role="alert"
              >
                {actionError}
              </div>
            )}

            {/* ── versions sidebar + content — same split as the
             *  cloud PackageDetail; a draft IS the working row ── */}
            <div className="flex items-stretch">
              <aside className="w-52 shrink-0 border-r border-border pr-4">
                <DraftVersionList
                  published={published ?? []}
                  onOpenCloud={
                    detail.published_id
                      ? () => onPublished(detail.published_id!)
                      : undefined
                  }
                />
              </aside>
              <div className="min-w-0 flex-1 pl-4">
                <Tabs defaultValue="readme">
                  <div className="flex h-10 items-center rounded-t-lg border border-border bg-muted/30 px-2">
                    <TabsList className="h-7 bg-transparent p-0">
                      <TabsTrigger value="readme" className="text-xs">
                        README
                      </TabsTrigger>
                      <TabsTrigger value="nodes" className="text-xs">
                        Nodes ({detail.node_count})
                      </TabsTrigger>
                      <TabsTrigger value="install" className="text-xs">
                        install.sh
                      </TabsTrigger>
                    </TabsList>
                  </div>
                  <div className="rounded-b-lg border border-t-0 border-border bg-card">
                    <TabsContent value="readme" className="m-0">
                      <LocalReadmePane
                        name={name}
                        text={detail.readme}
                        onSaved={load}
                      />
                    </TabsContent>
                    <TabsContent value="nodes" className="m-0">
                      <LocalNodesPane
                        name={name}
                        nodes={detail.nodes}
                        onAdd={() => {
                          setEditorFor(null)
                          setEditorOpen(true)
                        }}
                        onEdit={(n) => {
                          setEditorFor(n)
                          setEditorOpen(true)
                        }}
                        onDelete={(fn) => void deleteNode(fn)}
                        onError={setActionError}
                        onChanged={load}
                      />
                    </TabsContent>
                    <TabsContent value="install" className="m-0">
                      <LocalScriptPane
                        name={name}
                        text={detail.install_sh}
                        onSaved={load}
                      />
                    </TabsContent>
                  </div>
                </Tabs>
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
      {metaOpen && detail && (
        <LocalMetaDialog
          pkg={detail}
          onClose={() => setMetaOpen(false)}
          onSaved={() => {
            setMetaOpen(false)
            void load()
          }}
        />
      )}
      {publishOpen && detail && (
        <LocalPublishDialog
          name={name}
          latest={detail.latest_version}
          onClose={() => setPublishOpen(false)}
        />
      )}
      {editorOpen && (
        <NodeEditorDialog
          id={name}
          node={editorFor}
          onClose={() => setEditorOpen(false)}
          onSubmit={(spec) => api.hubLocalSaveNode(name, spec)}
          onSaved={() => {
            setEditorOpen(false)
            void load()
          }}
        />
      )}
    </div>
  )
}

/* ── versions — draft working row + the cloud history it published ── */

function DraftVersionList({
  published,
  onOpenCloud,
}: {
  published: HubVersion[]
  /** click a published version → jump to the cloud package */
  onOpenCloud?: () => void
}) {
  return (
    <div className="flex flex-col rounded-lg border border-border bg-card">
      <div className="flex h-10 items-center gap-1.5 border-b border-border px-3 text-xs font-medium">
        <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
        Versions
        <Badge variant="secondary" className="ml-auto text-[0.6rem]">
          {published.length}
        </Badge>
      </div>
      <div className="flex flex-col gap-1.5 p-2">
        {/* the draft itself — always the selected working row */}
        <div className="flex w-full items-center gap-1.5 rounded-md border border-primary bg-primary/10 px-3 py-2 font-mono text-[0.7rem] font-medium">
          <Edit3 className="h-3 w-3 shrink-0 text-blue-500" />
          <span>draft</span>
          <span className="min-w-0 flex-1 truncate text-[0.65rem] font-normal text-muted-foreground">
            working
          </span>
        </div>
        {published.map((v) => (
          <button
            key={v.version}
            onClick={onOpenCloud}
            disabled={!onOpenCloud}
            title={v.changelog || `v${v.version}`}
            className="flex w-full items-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-left font-mono text-[0.7rem] font-medium transition-colors hover:border-primary/40"
          >
            <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
            <span>v{v.version}</span>
            {v.changelog && (
              <span className="min-w-0 flex-1 truncate text-[0.65rem] font-normal text-muted-foreground">
                {v.changelog}
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  )
}

/* ── README pane — DocMarkdown view + textarea edit ─────────────────── */

function LocalReadmePane({
  name,
  text,
  onSaved,
}: {
  name: string
  text: string
  onSaved: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(text)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => setDraft(text), [text])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.hubLocalText(name, "readme", draft)
      setEditing(false)
      onSaved()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="p-4">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">
          README.md
        </span>
        {editing ? (
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 text-xs"
              onClick={() => {
                setEditing(false)
                setDraft(text)
              }}
              disabled={saving}
            >
              <X className="h-3 w-3" /> Cancel
            </Button>
            <Button
              size="sm"
              className="h-7 gap-1 text-xs"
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
            variant="ghost"
            size="sm"
            className="h-7 gap-1 text-xs"
            onClick={() => setEditing(true)}
          >
            <Pencil className="h-3 w-3" /> Edit
          </Button>
        )}
      </div>
      {error && <p className="mb-2 text-xs text-destructive">{error}</p>}
      {editing ? (
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={16}
          className="font-mono text-xs"
          placeholder="# My Package&#10;&#10;Describe what these nodes do…"
        />
      ) : text ? (
        <DocMarkdown text={text} />
      ) : (
        <p className="py-8 text-center text-xs text-muted-foreground">
          No README yet — click Edit to write one.
        </p>
      )}
    </div>
  )
}

/* ── install.sh pane ─────────────────────────────────────────────────── */

function LocalScriptPane({
  name,
  text,
  onSaved,
}: {
  name: string
  text: string
  onSaved: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(text)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => setDraft(text), [text])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.hubLocalText(name, "install-sh", draft)
      setEditing(false)
      onSaved()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="p-4">
      <div className="mb-2 flex items-center justify-between">
        <span className="font-mono text-xs font-medium text-muted-foreground">
          install.sh
        </span>
        {editing ? (
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 text-xs"
              onClick={() => {
                setEditing(false)
                setDraft(text)
              }}
              disabled={saving}
            >
              <X className="h-3 w-3" /> Cancel
            </Button>
            <Button
              size="sm"
              className="h-7 gap-1 text-xs"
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
            variant="ghost"
            size="sm"
            className="h-7 gap-1 text-xs"
            onClick={() => setEditing(true)}
          >
            <Pencil className="h-3 w-3" /> Edit
          </Button>
        )}
      </div>
      {error && <p className="mb-2 text-xs text-destructive">{error}</p>}
      {editing ? (
        <ScriptEditor value={draft} onChange={setDraft} />
      ) : text ? (
        <ScriptEditor value={text} readOnly />
      ) : (
        <p className="py-8 text-center text-xs text-muted-foreground">
          No install script — click Edit to add one.
        </p>
      )}
    </div>
  )
}

/* Compact Monaco — the same editor surface the canvas code tabs use,
 * but bounded: a fixed height + internal scrolling means a long
 * install.sh can never push the pane's Edit/Save controls off-screen.
 * readOnly doubles as the script's view mode (syntax highlighted). */
function ScriptEditor({
  value,
  readOnly,
  onChange,
}: {
  value: string
  readOnly?: boolean
  onChange?: (v: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const mode = useResolvedMode()

  useEffect(() => {
    if (!host.current) return
    const model = monaco.editor.createModel(
      value,
      languageFor("install.sh"),
    )
    const e = monaco.editor.create(host.current, {
      model,
      automaticLayout: true,
      readOnly: !!readOnly,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: "on",
      renderWhitespace: "selection",
      padding: { top: 8 },
      lineNumbersMinChars: 3,
      folding: false,
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
      ...codeFontSpec(),
    })
    const sub = e.onDidChangeModelContent(() =>
      onChangeRef.current?.(e.getValue()),
    )
    editor.current = e
    return () => {
      sub.dispose()
      model.dispose()
      e.dispose()
      editor.current = null
    }
    // mount once — value/readOnly stay in sync via the effects below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    try {
      defineSorceryTheme(mode === "dark")
      monaco.editor.setTheme(sorceryThemeName(mode === "dark"))
    } catch {
      monaco.editor.setTheme(mode === "dark" ? "vs-dark" : "vs")
    }
  }, [mode])

  useEffect(() => {
    editor.current?.updateOptions({ readOnly: !!readOnly })
  }, [readOnly])

  useEffect(() => {
    const e = editor.current
    if (e && e.getValue() !== value) e.setValue(value)
  }, [value])

  return (
    <div
      ref={host}
      className="h-[90vh] overflow-hidden rounded-md border border-border"
    />
  )
}

/* ── nodes pane — NodeCard grid + add/edit/delete ────────────────────── */

/* draft identity = node_id or function_name — the same key the store
 * and the palette use, so same-function_name nodes stay distinct rows */
const nodeKey = (n: HubNodeSpec) => n.node_id || n.function_name

function LocalNodesPane({
  name,
  nodes,
  onAdd,
  onEdit,
  onDelete,
  onError,
  onChanged,
}: {
  name: string
  nodes: HubNodeSpec[]
  onAdd: () => void
  onEdit: (n: HubNodeSpec) => void
  onDelete: (fn: string) => void
  onError: (m: string | null) => void
  onChanged: () => void
}) {
  const importRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [importErrors, setImportErrors] = useState<
    { name: string; issues: NodePackIssue[]; spec: unknown }[]
  >([])
  const [forcing, setForcing] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)

  /* Batch delete — same UX as the cloud NodesPane: Select mode turns
   * each card into a click-toggle with a destructive ring + checkbox
   * badge; Delete (N) confirms once then removes them one by one. */
  const batchDelete = async () => {
    if (selected.size === 0) return
    if (
      !(await confirmDialog({
        title: `Delete ${selected.size} node(s) from this draft?`,
        description: "This cannot be undone.",
        confirmText: "Delete",
        destructive: true,
      }))
    )
      return
    setDeleting(true)
    onError(null)
    let failed = 0
    for (const fn of selected) {
      try {
        await api.hubLocalDeleteNode(name, fn)
      } catch {
        failed += 1
      }
    }
    setDeleting(false)
    setSelecting(false)
    setSelected(new Set())
    if (failed > 0) onError(`${failed} node(s) failed to delete`)
    onChanged()
  }

  /* JSON import — accepts a bare array, {"nodes":[...]}, or a single
   * spec (the extension-hub-repos file shapes). Each spec is saved via
   * the draft endpoint, so the same validator gates it; failures are
   * counted and reported, healthy ones still land. */
  const importNodes = async (file: File) => {
    setImporting(true)
    setImportErrors([])
    onError(null)
    try {
      const parsed = JSON.parse(await file.text())
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.nodes)
          ? parsed.nodes
          : [parsed]
      /* Collect the validator's per-node issues instead of just a count —
       * a 422 carries {"detail": {"issues": [...]}} so the user can see
       * exactly which spec failed and why. */
      const failures: { name: string; issues: NodePackIssue[]; spec: unknown }[] = []
      for (const n of list) {
        try {
          await api.hubLocalSaveNode(name, n)
        } catch (e) {
          const detail =
            e instanceof ApiError &&
            typeof e.data.detail === "object" &&
            e.data.detail !== null
              ? (e.data.detail as { issues?: NodePackIssue[] }).issues
              : null
          failures.push({
            name: n?.function_name || n?.title || "unknown node",
            issues:
              Array.isArray(detail) && detail.length > 0
                ? detail
                : [
                    {
                      code: "error",
                      message:
                        e instanceof Error ? e.message : "save failed",
                    },
                  ],
            spec: n,
          })
        }
      }
      setImportErrors(failures)
      if (failures.length > 0)
        onError(
          `${failures.length} of ${list.length} nodes failed to import`,
        )
      onChanged()
    } catch (e) {
      onError(e instanceof Error ? e.message : "Import failed")
    } finally {
      setImporting(false)
    }
  }

  /* force-import — the validator's strict parity can disagree with a
   * working spec (declared dtype vs inferred, globals-produced outs).
   * `force` lands them anyway; issues stay visible on the node cards. */
  const importAnyway = async () => {
    setForcing(true)
    onError(null)
    const stillBad: typeof importErrors = []
    for (const f of importErrors) {
      try {
        const spec =
          typeof f.spec === "object" && f.spec !== null
            ? { ...(f.spec as Record<string, unknown>), force: true }
            : f.spec
        await api.hubLocalSaveNode(name, spec)
      } catch (e) {
        stillBad.push({
          ...f,
          issues: [
            {
              code: "error",
              message: e instanceof Error ? e.message : "save failed",
            },
          ],
        })
      }
    }
    setForcing(false)
    setImportErrors(stillBad)
    if (stillBad.length > 0)
      onError(`${stillBad.length} node(s) could not be imported`)
    onChanged()
  }

  return (
    <div className="p-4">
      <div className="mb-3 flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">
          {nodes.length} node{nodes.length === 1 ? "" : "s"} in this draft
        </span>
        <div className="flex items-center gap-1.5">
          {selecting ? (
            <>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() =>
                  setSelected(new Set(nodes.map((n) => nodeKey(n))))
                }
              >
                All
              </Button>
              <Button
                variant="destructive"
                size="sm"
                className="h-7 gap-1 text-xs"
                onClick={() => void batchDelete()}
                disabled={selected.size === 0 || deleting}
              >
                {deleting ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Trash2 className="h-3 w-3" />
                )}
                Delete ({selected.size})
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs"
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
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs"
                onClick={() => setSelecting(true)}
                title="Select multiple nodes"
              >
                <ListChecks className="h-3 w-3" /> Select
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs"
                onClick={onAdd}
              >
                <Plus className="h-3 w-3" /> Add node
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-xs"
                onClick={() => importRef.current?.click()}
                disabled={importing}
                title="Import nodes from a JSON file"
              >
                {importing ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Upload className="h-3 w-3" />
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
        </div>
      </div>
      {importErrors.length > 0 && (
        <div className="mb-3 rounded border border-destructive/30 bg-destructive/5 px-3 py-2">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[10px] font-medium text-destructive">
              {importErrors.length} node(s) failed to import
            </span>
            <span className="flex items-center gap-2">
              <button
                onClick={() => void importAnyway()}
                disabled={forcing}
                className="text-[10px] font-medium text-destructive hover:underline disabled:opacity-50"
              >
                {forcing ? "Importing…" : "Import anyway"}
              </button>
              <button
                onClick={() => setImportErrors([])}
                className="text-[10px] text-muted-foreground hover:text-foreground"
              >
                Dismiss
              </button>
            </span>
          </div>
          <ul className="space-y-1.5 text-[10px] text-destructive">
            {importErrors.map((f) => (
              <li key={f.name}>
                <span className="font-mono font-medium">{f.name}</span>
                <ul className="ml-3 mt-0.5 space-y-0.5 text-destructive/80">
                  {f.issues.map((i, idx) => (
                    <li key={idx}>
                      {i.code}: {i.message}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
      {nodes.length === 0 ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          No nodes yet — Add node to write the first one.
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,240px)] gap-4">
          {nodes.map((n) => {
            const isSel = selected.has(nodeKey(n))
            return (
              <div
                key={nodeKey(n)}
                className={cn(
                  "group relative rounded-lg",
                  selecting && "cursor-pointer",
                  selecting && isSel && "ring-2 ring-destructive",
                )}
                onClick={
                  selecting
                    ? () =>
                        setSelected((s) => {
                          const next = new Set(s)
                          if (isSel) next.delete(nodeKey(n))
                          else next.add(nodeKey(n))
                          return next
                        })
                    : undefined
                }
              >
                <NodeCard node={n} />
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
                ) : (
                  <div className="absolute right-1.5 top-1.5 z-50 hidden gap-1 group-hover:flex">
                    <Button
                      variant="secondary"
                      size="icon-sm"
                      className="h-6 w-6"
                      title={`Edit ${n.function_name}`}
                      onClick={() => onEdit(n)}
                    >
                      <Pencil className="h-3 w-3" />
                    </Button>
                    <Button
                      variant="secondary"
                      size="icon-sm"
                      className="h-6 w-6 text-destructive"
                      title={`Delete ${n.function_name}`}
                      onClick={() => onDelete(nodeKey(n))}
                    >
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/* ── dialogs ─────────────────────────────────────────────────────────── */

function LocalMetaDialog({
  pkg,
  onClose,
  onSaved,
}: {
  pkg: LocalDetail
  onClose: () => void
  onSaved: () => void
}) {
  const [displayName, setDisplayName] = useState(pkg.display_name)
  const [description, setDescription] = useState(pkg.description)
  const [license, setLicense] = useState(pkg.license)
  const [tags, setTags] = useState(pkg.tags.join(", "))
  const [visibility, setVisibility] = useState(pkg.visibility)
  const [envText, setEnvText] = useState(
    pkg.environment ? JSON.stringify(pkg.environment, null, 2) : "",
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async () => {
    let environment: PackEnvironment | null = null
    const trimmed = envText.trim()
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed)
        if (typeof parsed !== "object" || parsed === null)
          throw new Error("not an object")
        environment = parsed as PackEnvironment
      } catch {
        setError("Environment must be a JSON object — e.g. " +
          '{"manager":"conda","name":"rdkit-biostudio","packages":["rdkit"]}')
        return
      }
    }
    setBusy(true)
    setError(null)
    try {
      await api.hubLocalPatch(pkg.name, {
        display_name: displayName.trim(),
        description: description.trim(),
        license: license.trim(),
        visibility,
        environment,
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
            Draft metadata — carried into the registry manifest on publish.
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
            <Label htmlFor="lm-display" className="text-xs">
              Display name
            </Label>
            <Input
              id="lm-display"
              className="h-8 text-xs"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="lm-desc" className="text-xs">
              Description
            </Label>
            <Textarea
              id="lm-desc"
              rows={2}
              className="text-xs"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lm-license" className="text-xs">
                License
              </Label>
              <Input
                id="lm-license"
                placeholder="MIT"
                className="h-8 text-xs"
                value={license}
                onChange={(e) => setLicense(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lm-tags" className="text-xs">
                Tags (comma-separated)
              </Label>
              <Input
                id="lm-tags"
                className="h-8 text-xs"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={visibility === "private"}
              onChange={(e) =>
                setVisibility(e.target.checked ? "private" : "public")
              }
            />
            Private when published — only you can see it
          </label>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="lm-env" className="text-xs">
              Environment (optional JSON)
            </Label>
            <Textarea
              id="lm-env"
              rows={3}
              className="font-mono text-[11px]"
              placeholder='{"manager":"conda","name":"rdkit-biostudio","python":"3.12","packages":["rdkit"],"channels":["conda-forge"]}'
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
            />
            <p className="text-[0.65rem] text-muted-foreground">
              Provisioned at install time — the env is created and its
              deps installed, then nodes pin to its interpreter. install.sh
              never runs on the host.
            </p>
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
            <Button type="submit" size="sm" className="gap-1 text-xs" disabled={busy}>
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function LocalPublishDialog({
  name,
  latest,
  onClose,
}: {
  name: string
  latest: string | null
  onClose: () => void
}) {
  const username = useHub((s) => s.status?.username)
  const task = usePublishes((s) => s.tasks[name])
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
  const [error, setError] = useState<string | null>(null)
  const busy = task?.status === "running"
  const progress = busy ? task.message : null

  const close = () => {
    if (busy) {
      toast.info("Publish continues in the background", {
        description: progress ?? `Uploading ${name} to the hub…`,
      })
    }
    onClose()
  }

  const publish = async () => {
    if (!/^\d+\.\d+\.\d+$/.test(version.trim())) {
      setError("Version must be semver (e.g. 1.2.0)")
      return
    }
    setError(null)
    try {
      // Completion (navigate + close) is handled by LocalPackageDetail's
      // effect on the store task — works even if this dialog was closed.
      await usePublishes.getState().start({
        name,
        version: version.trim(),
        changelog,
      })
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setError("Sign in to Sorcery Hub first, then publish again.")
      } else if (e instanceof ApiError && e.status === 409) {
        setError(e.message)
      } else {
        setError(e instanceof ApiError ? e.message : "Publish failed")
      }
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && close()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Publish {name}</DialogTitle>
          <DialogDescription>
            Pushes the draft to{" "}
            <span className="font-mono">{username}/<wbr />{name}</span> and tags
            it as v{version || "X.Y.Z"} — immutable once published.
            {busy
              ? " You can close this dialog; publish keeps running."
              : null}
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
            <Label htmlFor="lp-version" className="text-xs">
              Version (semver)
            </Label>
            <Input
              id="lp-version"
              placeholder={latest ? `${latest} →` : "1.0.0"}
              autoFocus
              className="h-8 font-mono text-xs"
              value={version}
              disabled={busy}
              onChange={(e) => setVersion(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="lp-notes" className="text-xs">
              Changelog
            </Label>
            <Textarea
              id="lp-notes"
              rows={4}
              className="text-xs"
              placeholder="What changed in this release…"
              value={changelog}
              disabled={busy}
              onChange={(e) => setChangelog(e.target.value)}
            />
          </div>
          {busy && progress && (
            <div
              className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
              role="status"
              aria-live="polite"
            >
              <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{progress}</div>
                {typeof task?.i === "number" && typeof task?.n === "number" && (
                  <div className="mt-1 h-1.5 overflow-hidden rounded bg-muted">
                    <div
                      className="h-full bg-primary transition-[width]"
                      style={{
                        width: `${Math.min(100, (task.i / task.n) * 100)}%`,
                      }}
                    />
                  </div>
                )}
              </div>
            </div>
          )}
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
              onClick={close}
            >
              {busy ? "Close" : "Cancel"}
            </Button>
            <Button
              type="submit"
              size="sm"
              className="gap-1 text-xs"
              disabled={busy || !version.trim()}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {busy ? "Publishing…" : "Publish to hub"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
