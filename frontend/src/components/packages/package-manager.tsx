/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Package Manager — drill-in flow: pick an environment, then manage it.
 *
 *   view 1  env list grouped by manager (conda envs, per-user venvs, apt,
 *           brew) + "new env" — each env is a separate install target
 *   view 2  env detail: Installed | Search & install tabs; mutations
 *           become jobs whose stdout streams live over /ws into the log
 *           strip at the bottom
 *
 * Jobs survive panel switches (they're backend-owned); the ws feed only
 * carries this user's jobs (owner-tagged server-side).
 */

import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeft, Boxes, CircleCheck, CircleX, Download, HardDrive,
  Loader2, PackageOpen, Plus, RefreshCw, Search, Square, Trash2,
  TriangleAlert, XCircle,
} from "lucide-react"
import { toast } from "sonner"
import { api, type PkgEnv, type PkgItem, type PkgJob } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"
import { cn } from "@/lib/utils"
import { LogViewer, type LogLine } from "@/components/editor/log/log-viewer"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog"
import {
  Tabs, TabsContent, TabsList, TabsTrigger,
} from "@/components/ui/tabs"

const MANAGER_ICON: Record<string, typeof Boxes> = {
  conda: Boxes, venv: PackageOpen, apt: HardDrive, brew: HardDrive,
}

const STATUS_COLOR: Record<string, string> = {
  queued: "text-muted-foreground",
  running: "text-blue-400",
  done: "text-green-400",
  failed: "text-red-400",
  cancelled: "text-yellow-400",
}

export function PackageManager() {
  const [envs, setEnvs] = useState<PkgEnv[]>([])
  const [managers, setManagers] = useState<string[]>([])
  const [envId, setEnvId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [jobs, setJobs] = useState<PkgJob[]>([])
  const [liveLog, setLiveLog] = useState<Record<string, string[]>>({})
  const [openJob, setOpenJob] = useState<string | null>(null)
  const selected = envs.find((e) => e.id === envId) ?? null
  const mounted = useRef(true)

  const refreshEnvs = useCallback(async () => {
    setLoading(true)
    try {
      const [m, e, j] = await Promise.all([
        api.pkgManagers(), api.pkgEnvs(), api.pkgJobs(),
      ])
      if (!mounted.current) return
      setManagers(m.managers.map((x) => x.id))
      setEnvs(e.envs)
      setJobs(j.jobs.slice().reverse())
    } catch (err) {
      toast.error(`package manager: ${err instanceof Error ? err.message : "load failed"}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void refreshEnvs()
    const un = subscribeWs((ev) => {
      if (ev.type !== "pkg.job") return
      const d = ev.data as {
        job?: PkgJob; job_id?: string; line?: string
      }
      if (d.line && d.job_id) {
        setLiveLog((s) => ({
          ...s,
          [d.job_id!]: [...(s[d.job_id!] ?? []).slice(-1999), d.line!],
        }))
      }
      if (d.job) {
        const job = d.job
        setJobs((s) => {
          const i = s.findIndex((x) => x.id === job.id)
          if (i < 0) return [job, ...s]
          const next = s.slice()
          next[i] = job
          return next
        })
        if (job.status === "done" && job.action === "create-env")
          void refreshEnvs()
      }
    })
    return () => {
      mounted.current = false
      un()
    }
  }, [refreshEnvs])

  const envJobs = jobs.filter((j) => !envId || j.env_id === envId)
  // managers omits 'conda' when no conda/mamba exe is detectable on the
  // host — surface that as a warning rather than a silently missing env
  const condaMissing = managers.length > 0 && !managers.includes("conda")

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      {selected ? (
        <EnvDetail
          env={selected}
          onBack={() => setEnvId(null)}
          jobs={envJobs}
          setOpenJob={setOpenJob}
        />
      ) : (
        <EnvList
          envs={envs}
          condaMissing={condaMissing}
          loading={loading}
          onRefresh={refreshEnvs}
          onSelect={setEnvId}
          onCreate={() => setCreateOpen(true)}
          onRemove={async (env) => {
            try {
              await api.pkgRemoveEnv(env.id)
              toast.info(`removing ${env.name}…`)
            } catch (e) {
              toast.error(e instanceof Error ? e.message : "remove failed")
            }
          }}
        />
      )}

      {/* job strip — visible in both views so a long install keeps
          reporting while you browse; clicking opens the full log dialog */}
      {envJobs.length > 0 && (
        <div className="shrink-0 border-t border-border">
          {envJobs.slice(0, 4).map((j) => (
            <div key={j.id} className="flex items-center pr-1">
              <button
                onClick={() => setOpenJob(j.id)}
                title="Show job log"
                className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden px-3 py-1.5 text-left text-caption hover:bg-accent/50"
              >
                <JobDot status={j.status} />
                <span className="min-w-0 flex-1 truncate">
                  {j.action}{" "}
                  {j.packages.length > 0 ? j.packages.join(", ") : j.env_id}
                </span>
                <span className={cn("ml-auto font-mono text-micro", STATUS_COLOR[j.status])}>
                  {j.status}
                </span>
              </button>
              {(j.status === "running" || j.status === "queued") && (
                <button
                  onClick={() => void api.pkgCancelJob(j.id)}
                  title="Stop job"
                  className="shrink-0 rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <Square className="h-3 w-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {openJob && jobs.some((j) => j.id === openJob) && (
        <JobLogDialog
          job={jobs.find((j) => j.id === openJob)!}
          live={liveLog[openJob]}
          onClose={() => setOpenJob(null)}
        />
      )}

      <CreateEnvDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        managers={managers}
        onCreated={(j) => {
          setJobs((s) => [j, ...s])
          setOpenJob(j.id)
        }}
      />
    </div>
  )
}

function JobDot({ status }: { status: string }) {
  if (status === "running") return <Loader2 className="h-3 w-3 animate-spin text-blue-400" />
  if (status === "done") return <CircleCheck className="h-3 w-3 text-green-400" />
  if (status === "failed") return <CircleX className="h-3 w-3 text-red-400" />
  if (status === "cancelled") return <XCircle className="h-3 w-3 text-yellow-400" />
  return <Loader2 className="h-3 w-3 text-muted-foreground" />
}

/* Full job output in a dialog — scrollable top-to-bottom, pins to the
 * tail while streaming (scrolling up un-pins so you can read), and a
 * Stop button SIGTERMs the process group for queued/running jobs. */
function JobLogDialog({
  job,
  live,
  onClose,
}: {
  job: PkgJob
  live?: string[]
  onClose: () => void
}) {
  const [stored, setStored] = useState<string[] | null>(null)
  const [stopping, setStopping] = useState(false)
  const tail = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)

  useEffect(() => {
    setStored(null)
    pinned.current = true
    api.pkgJobDetail(job.id)
      .then((r) => setStored(r.job.log ?? []))
      .catch(() => setStored([]))
  }, [job.id])

  const lines = live?.length ? live : (stored ?? job.log ?? [])
  useEffect(() => {
    const el = tail.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [lines.length])

  const running = job.status === "running" || job.status === "queued"
  const logLines: LogLine[] = lines.map((t) => ({
    ts: "",
    level: /error|failed|traceback/i.test(t) ? "err" : t.startsWith("$") || /exited/.test(t) ? "warn" : "info",
    text: t,
  }))

  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent className="flex h-[80vh] flex-col sm:max-w-[80vw]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <JobDot status={job.status} />
            {job.action}{" "}
            {job.packages.length > 0 ? job.packages.join(" ") : job.env_id}
          </DialogTitle>
          <DialogDescription className="font-mono text-[11px]">
            {job.env_id} · {job.id} · {job.status}
          </DialogDescription>
        </DialogHeader>

        <div
          ref={tail}
          onScroll={(e) => {
            const el = e.currentTarget
            pinned.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 24
          }}
          className="min-h-0 flex-1 overflow-y-auto rounded-md border border-border bg-muted/30"
        >
          {lines.length === 0 && stored === null ? (
            <div className="flex items-center gap-2 px-3 py-4 text-micro text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" /> loading log…
            </div>
          ) : (
            <LogViewer
              lines={logLines}
              showTimestamp={false}
              wrap
              fontSize={11}
              className="overflow-visible"
            />
          )}
        </div>

        <div className="flex items-center justify-end gap-2">
          {running && (
            <Button
              variant="outline"
              size="sm"
              disabled={stopping}
              className="gap-1 text-destructive hover:text-destructive"
              onClick={async () => {
                setStopping(true)
                try {
                  await api.pkgCancelJob(job.id)
                } finally {
                  setStopping(false)
                }
              }}
            >
              {stopping ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Square className="h-3 w-3" />
              )}
              Stop
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/* ---------------------------------------------------------- env list */

function EnvList({
  envs, condaMissing, loading, onRefresh, onSelect, onCreate, onRemove,
}: {
  envs: PkgEnv[]
  condaMissing: boolean
  loading: boolean
  onRefresh: () => void
  onSelect: (id: string) => void
  onCreate: () => void
  onRemove: (env: PkgEnv) => void
}) {
  const groups = new Map<string, PkgEnv[]>()
  for (const e of envs) {
    const g = groups.get(e.manager) ?? []
    g.push(e)
    groups.set(e.manager, g)
  }
  return (
    <>
      <div className="flex items-center justify-between px-3 py-2">
        <span className="text-caption text-muted-foreground">
          Environments ({envs.length})
        </span>
        <div className="flex items-center gap-1">
          <button onClick={onCreate} title="New environment"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button onClick={onRefresh} title="Refresh"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {condaMissing && (
          <div className="mx-3 mt-1 flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-micro text-amber-600 dark:text-amber-500">
            <TriangleAlert className="mt-px h-3 w-3 shrink-0" />
            <span>
              conda not detected — install Miniconda (or mamba) to enable
              conda environments
            </span>
          </div>
        )}
        {[...groups.entries()].map(([mgr, list]) => (
          <div key={mgr}>
            <div className="px-3 pt-2 pb-1 text-micro font-medium uppercase tracking-wide text-muted-foreground/70">
              {mgr}
            </div>
            {list.map((e) => {
              const Icon = MANAGER_ICON[e.manager] ?? Boxes
              const removable = !e.is_default && e.manager !== "apt" && e.manager !== "brew"
              return (
                <div key={e.id}
                  draggable
                  title={`${e.id} — drag onto a runbook canvas for a String node of its path`}
                  onDragStart={(ev) => {
                    ev.dataTransfer.effectAllowed = "copy"
                    ev.dataTransfer.setData(
                      "application/x-sorcery-env",
                      JSON.stringify({
                        id: e.id,
                        path: e.path,
                        name: e.name,
                        manager: e.manager,
                      })
                    )
                  }}
                  className="group flex w-full cursor-grab items-center gap-2 px-3 py-1.5 hover:bg-accent/50 active:cursor-grabbing">
                  <button onClick={() => onSelect(e.id)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                    <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate text-xs">{e.name}</span>
                    {e.origin === "user" && (
                      <span className="shrink-0 rounded bg-primary/10 px-1 text-micro text-primary">yours</span>
                    )}
                    {e.is_default && (
                      <span className="shrink-0 rounded bg-muted px-1 text-micro text-muted-foreground">base</span>
                    )}
                  </button>
                  {removable && (
                    <button
                      onClick={() => onRemove(e)}
                      title={`Delete ${e.name}`}
                      className="hidden rounded p-0.5 text-muted-foreground hover:text-destructive group-hover:block">
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        ))}
        {envs.length === 0 && (
          <div className="flex items-center justify-center gap-2 px-3 py-8 text-caption text-muted-foreground">
            {loading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                detecting environments…
              </>
            ) : (
              "No environments detected"
            )}
          </div>
        )}
      </ScrollArea>
    </>
  )
}

const PAGE = 300

/* --------------------------------------------------------- env detail */

function EnvDetail({
  env, onBack, jobs, setOpenJob,
}: {
  env: PkgEnv
  onBack: () => void
  jobs: PkgJob[]
  setOpenJob: (id: string | null) => void
}) {
  const [tab, setTab] = useState<"installed" | "search">("installed")
  const [installed, setInstalled] = useState<PkgItem[]>([])
  const [results, setResults] = useState<PkgItem[]>([])
  const [query, setQuery] = useState("")
  const [loadingList, setLoadingList] = useState(false)
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false) // at least one query ran
  const [filter, setFilter] = useState("")
  const running = jobs.some((j) => j.status === "running" || j.status === "queued")

  const loadInstalled = useCallback(async () => {
    setLoadingList(true)
    try {
      const r = await api.pkgInstalled(env.id)
      setInstalled(r.packages)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "failed to list packages")
    } finally {
      setLoadingList(false)
    }
  }, [env.id])

  useEffect(() => {
    setInstalled([]); setResults([]); setQuery(""); setFilter(""); setSearched(false)
    void loadInstalled()
  }, [loadInstalled])

  // when a job for this env finishes, refresh the installed list
  const doneRef = useRef(new Set<string>())
  useEffect(() => {
    for (const j of jobs) {
      if ((j.status === "done" || j.status === "failed" || j.status === "cancelled")
          && !doneRef.current.has(j.id)) {
        doneRef.current.add(j.id)
        void loadInstalled()
      }
    }
  }, [jobs, loadInstalled])

  const doSearch = async () => {
    if (!query.trim()) return
    setSearching(true)
    setSearched(true)
    setResults([])
    try {
      const r = await api.pkgSearch(env.id, query.trim())
      setResults(r.packages)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "search failed")
    } finally {
      setSearching(false)
    }
  }

  const submit = async (action: "install" | "remove", pkgs: string[]) => {
    try {
      const r = await api.pkgJob(env.id, action, pkgs)
      setOpenJob(r.job.id)
      toast.info(`${action} ${pkgs.join(", ")} → job ${r.job.id}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "job failed to start")
    }
  }

  const shown = filter
    ? installed.filter((p) => p.name.toLowerCase().includes(filter.toLowerCase()))
    : installed
  // apt lists thousands — render in chunks so the DOM stays small
  const [limit, setLimit] = useState(PAGE)
  useEffect(() => setLimit(PAGE), [filter, env.id])
  const visible = shown.slice(0, limit)

  return (
    <Tabs
      value={tab}
      onValueChange={(v) => setTab(v as "installed" | "search")}
      className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden"
    >
      {/* env header — back, name, manager badge, live spinner */}
      <div className="flex min-w-0 items-center gap-1 px-2 py-1.5">
        <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={onBack}>
          <ArrowLeft className="h-3.5 w-3.5" />
        </Button>
        <span className="min-w-0 truncate text-xs font-medium">{env.name}</span>
        <Badge variant="secondary" className="shrink-0 px-1.5 py-px text-micro">{env.manager}</Badge>
        {running && <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin text-blue-400" />}
      </div>

      <TabsList className="mx-2 mb-1.5 grid h-7 w-auto shrink-0 grid-cols-2">
        <TabsTrigger value="installed" className="h-6 text-caption">
          Installed ({installed.length})
        </TabsTrigger>
        <TabsTrigger value="search" className="h-6 text-caption">
          Search & install
        </TabsTrigger>
      </TabsList>

      <TabsContent value="installed" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="shrink-0 px-2 py-1.5">
          <Input value={filter} onChange={(e) => setFilter(e.target.value)}
            placeholder="filter…" className="h-6 text-caption" />
        </div>
        <ScrollArea className="min-h-0 flex-1">
          {loadingList ? (
            <div className="flex items-center justify-center gap-2 px-3 py-8 text-caption text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              loading packages…
            </div>
          ) : (
            <>
              {visible.map((p) => (
                <div key={p.name}
                  className="group flex min-w-0 items-center gap-2 overflow-hidden px-3 py-1 hover:bg-accent/40">
                  <span className="min-w-0 flex-1 truncate text-xs">{p.name}</span>
                  <span className="shrink-0 font-mono text-micro text-muted-foreground">{p.version}</span>
                  {p.channel && p.channel !== "pypi" && (
                    <Badge variant="outline" className="shrink-0 px-1 py-px text-micro">{p.channel}</Badge>
                  )}
                  <Button variant="ghost" size="icon" title={`Remove ${p.name}`} disabled={running}
                    onClick={() => submit("remove", [p.name])}
                    className="invisible h-5 w-5 shrink-0 text-muted-foreground hover:text-destructive group-hover:visible">
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              ))}
              {shown.length === 0 && (
                <div className="px-3 py-4 text-caption text-muted-foreground">
                  {filter ? "no matches" : "no packages"}
                </div>
              )}
              {shown.length > limit && (
                <Button variant="ghost" size="sm"
                  className="h-6 w-full rounded-none text-caption text-muted-foreground"
                  onClick={() => setLimit((n) => n + PAGE)}>
                  show {Math.min(PAGE, shown.length - limit)} more ({shown.length - limit} hidden)
                </Button>
              )}
            </>
          )}
        </ScrollArea>
      </TabsContent>

      <TabsContent value="search" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 gap-1 px-2 py-1.5">
          <Input value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void doSearch()}
            placeholder={env.manager === "conda" ? "search conda-forge/bioconda…" : "search…"}
            className="h-6 min-w-0 text-caption" />
          <Button size="sm" variant="ghost" className="h-6 w-7 shrink-0 px-0" disabled={searching} onClick={doSearch}>
            {searching ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />}
          </Button>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          {searching ? (
            <div className="flex items-center justify-center gap-2 px-3 py-8 text-caption text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {env.manager === "conda" ? "searching channels (first hit is slow)…" : "searching…"}
            </div>
          ) : (
            <>
          {results.map((p) => (
            <div key={p.name}
              className="flex min-w-0 items-center gap-2 overflow-hidden px-3 py-1.5 hover:bg-accent/40">
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs">{p.name}</div>
                {p.summary && (
                  <div className="truncate text-micro text-muted-foreground">{p.summary}</div>
                )}
              </div>
              {p.version && (
                <span className="shrink-0 font-mono text-micro text-muted-foreground">{p.version}</span>
              )}
              <Button variant="ghost" size="icon" title={`Install ${p.name}`} disabled={running}
                onClick={() => {
                  // conda wants name=version, pip wants name==version,
                  // apt/brew take bare names
                  const spec = !p.version ? p.name
                    : env.manager === "venv" ? `${p.name}==${p.version}`
                    : env.manager === "conda" ? `${p.name}=${p.version}`
                    : p.name
                  void submit("install", [spec])
                }}
                className="h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground">
                <Download className="h-3 w-3" />
              </Button>
            </div>
          ))}
          {results.length === 0 && (
            <div className="px-3 py-4 text-caption text-muted-foreground">
              {searched ? "no results" : "search for a package"}
            </div>
          )}
            </>
          )}
        </ScrollArea>
      </TabsContent>
    </Tabs>
  )
}

/* -------------------------------------------------------- create env */

function CreateEnvDialog({
  open, onClose, managers, onCreated,
}: {
  open: boolean
  onClose: () => void
  managers: string[]
  onCreated: (j: PkgJob) => void
}) {
  const creatable = managers.filter((m) => m === "conda" || m === "venv")
  const [manager, setManager] = useState("venv")
  const [name, setName] = useState("")
  const [py, setPy] = useState("")
  const [busy, setBusy] = useState(false)

  const create = async () => {
    if (!name.trim()) return
    setBusy(true)
    try {
      const r = await api.pkgCreateEnv(manager, name.trim(), py || undefined)
      onCreated(r.job)
      onClose()
      setName(""); setPy("")
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "create failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>New environment</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="flex gap-1">
            {creatable.map((m) => (
              <button key={m} onClick={() => setManager(m)}
                className={cn(
                  "rounded-md border px-3 py-1.5 text-xs",
                  manager === m
                    ? "border-primary bg-accent text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground"
                )}>
                {m === "conda" ? "conda" : "venv"}
              </button>
            ))}
          </div>
          <Input value={name} onChange={(e) => setName(e.target.value)}
            placeholder="env name (letters, digits, -_.)"
            onKeyDown={(e) => e.key === "Enter" && void create()} />
          {manager === "conda" && (
            <Input value={py} onChange={(e) => setPy(e.target.value)}
              placeholder="python version (optional, e.g. 3.12)" />
          )}
          <div className="text-micro text-muted-foreground">
            {manager === "conda"
              ? "conda create -n <name> -y — env lands in the host's envs dir"
              : "python -m venv — env lands under your sorcery user dir"}
          </div>
          <Button onClick={create} disabled={busy || !name.trim()}>
            {busy && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
            Create
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
