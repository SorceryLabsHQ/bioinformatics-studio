/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Pack install tracking — global so an install keeps reporting (and the
 * backend keeps working) when the user navigates away from the Hub page.
 *
 * The backend streams every provisioning step over /ws as `pkg.job`
 * events (PkgJobService): a `job` snapshot on start/finish and `line`
 * events as stdout flows. install.sh runs carry env_id `pack:{packId}`;
 * declared-environment installs submit conda/venv jobs instead, so a
 * running task also claims any job created after it started — env jobs
 * only ever spawn during provisioning.
 */

import { create } from "zustand"
import { api, type HubInstallResult, type PkgJob } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"
import { track } from "@/lib/posthog"
import { useHub } from "@/stores/hub"
import { useUi } from "@/stores/ui"
import { setCustomNodes } from "@/components/editor/canvas/model/custom"

const LOG_CAP = 2000
const CLAIM_GRACE_S = 3 // job.created_at vs task start clock skew

export interface InstallJob {
  id: string
  env_id: string
  action: string
  status: PkgJob["status"]
  log: string[]
}

/** hub.install ws payload — installer.INSTALLS' public entry, emitted
 *  when an agent-driven install (db_query db=hub op=install) starts,
 *  progresses, and settles. */
interface HubInstallEvent {
  install_id: string
  pack: string
  version?: string | null
  status: "running" | "done" | "failed"
  phase?: string | null
  started_at?: number
  finished_at?: number | null
  installed?: number
  skipped?: string[]
  environment?: HubInstallResult["environment"]
  nodes_only?: boolean
  nodes?: string[]
  error?: { code?: string; message?: string } | null
  jobs?: string[]
}

export interface InstallTask {
  /** "hub:owner/name" | "local:name" */
  key: string
  /** backend pack id — hub "owner/name", local "local:name" */
  packId: string
  label: string
  kind: "hub" | "local"
  status: "running" | "done" | "error"
  startedAt: number
  jobs: Record<string, InstallJob>
  jobOrder: string[]
  result?: Partial<HubInstallResult>
  error?: string
  /** latest backend phase — fills the headline until a job claims it */
  phase?: string
  /** log dialog open */
  open: boolean
}

export interface InstallOutcome {
  task: InstallTask
  result?: HubInstallResult
  error?: unknown
}

export function jobLabel(action: string, envId: string): string {
  switch (action) {
    case "install-sh":
      return "Running install.sh"
    case "create-env":
      return `Creating ${envId}`
    case "install":
      return `Installing deps into ${envId}`
    case "remove-env":
      return `Removing ${envId}`
    default:
      return `${action} ${envId}`
  }
}

/** Newest in-flight job's label — the headline under a task. */
export function taskPhase(t: InstallTask): string {
  const live = t.jobOrder
    .map((id) => t.jobs[id])
    .filter((j) => j && (j.status === "queued" || j.status === "running"))
    .pop()
  return live
    ? jobLabel(live.action, live.env_id)
    : (t.phase ?? "Installing nodes")
}

/* A pack install/uninstall mutates the palette's custom nodes — refresh
 * the shared registry and bump nodesVersion so a mounted Nodes panel
 * reloads. Fire-and-forget: a failed refresh leaves the palette as it
 * was, exactly like before. */
export async function refreshCustomPalette(): Promise<void> {
  try {
    const { nodes } = await api.customNodes()
    setCustomNodes(nodes)
    useUi.getState().bumpNodes()
  } catch {
    /* backend down / unauth — palette stays as it was */
  }
}

interface InstallsState {
  items: InstallTask[]
  /** Attach the /ws listener — call once at mount so backend-started
   *  (agent) installs surface even before any UI install runs. */
  bind: () => void
  install: (args: {
    key: string
    packId: string
    label: string
    kind: "hub" | "local"
    version?: string
    /** land nodes only — no env provisioning, no install.sh */
    nodesOnly?: boolean
  }) => Promise<InstallOutcome>
  setOpen: (key: string, open: boolean) => void
  dismiss: (key: string) => void
  backfill: (key: string) => Promise<void>
  cancel: (key: string) => Promise<void>
}

let wsBound = false

export const useInstalls = create<InstallsState>((set, get) => {
  const patch = (key: string, p: Partial<InstallTask>) =>
    set((s) => ({
      items: s.items.map((t) => (t.key === key ? { ...t, ...p } : t)),
    }))

  const upsertJob = (key: string, job: PkgJob) => {
    set((s) => ({
      items: s.items.map((t) => {
        if (t.key !== key) return t
        const prev = t.jobs[job.id]
        return {
          ...t,
          jobs: {
            ...t.jobs,
            [job.id]: {
              id: job.id,
              env_id: job.env_id,
              action: job.action,
              status: job.status,
              log: prev?.log ?? [],
            },
          },
          jobOrder: prev ? t.jobOrder : [...t.jobOrder, job.id],
        }
      }),
    }))
  }

  const appendLine = (jobId: string, line: string) => {
    set((s) => ({
      items: s.items.map((t) => {
        const job = t.jobs[jobId]
        if (!job) return t
        const log = [...job.log, line]
        if (log.length > LOG_CAP) log.splice(0, log.length - LOG_CAP)
        return { ...t, jobs: { ...t.jobs, [jobId]: { ...job, log } } }
      }),
    }))
  }

  /** Route one `pkg.job` payload to the task it belongs to. */
  const onJob = (job: PkgJob) => {
    const items = get().items
    // already claimed — status update only
    const owner = items.find((t) => t.jobs[job.id])
    if (owner) return upsertJob(owner.key, job)
    const running = items.filter((t) => t.status === "running")
    // install.sh jobs are tagged pack:{packId} — exact match first
    const direct = running.find(
      (t) => job.env_id === `pack:${t.packId}`
    )
    const target =
      direct ??
      running
        .filter((t) => job.created_at >= t.startedAt - CLAIM_GRACE_S)
        .sort((a, b) => a.startedAt - b.startedAt)[0]
    if (target) upsertJob(target.key, job)
  }

  const onLine = (jobId: string, line: string) => appendLine(jobId, line)

  /* An install the backend started on its own (agent db=hub install):
   * mirror it into a task so the rail indicator, the streamed pkg.job
   * logs and the installed-list refresh behave exactly like the
   * install button was pressed. */
  const onHubInstall = (e: HubInstallEvent) => {
    if (!e?.pack) return
    /* local drafts key as "local:<name>" in the UI — the ws mirror must
     * land on the same key or it shows a phantom second task */
    const key = e.pack.startsWith("local:") ? e.pack : `hub:${e.pack}`
    const status =
      e.status === "failed" ? "error"
      : e.status === "done" ? "done" : "running"
    /* UI tasks key hub packs "hub:owner/name" but locals "local:name" —
     * match on packId too so the install_pack ws mirror dedupes onto
     * the task the Install button already created */
    const existing = get().items.find(
      (t) => t.key === key || t.packId === e.pack
    )
    const result: Partial<HubInstallResult> | undefined =
      status === "done"
        ? {
            pack: e.pack,
            version: e.version ?? null,
            installed: e.installed ?? 0,
            skipped: e.skipped ?? [],
            environment: e.environment ?? null,
            nodes_only: e.nodes_only,
          }
        : undefined
    const error =
      status === "error"
        ? (e.error?.message ?? "Install failed")
        : undefined
    if (!existing) {
      set((s) => ({
        items: [
          ...s.items.filter((t) => t.key !== key),
          {
            key,
            packId: e.pack,
            label: e.pack.replace(/^local:/, "").split("/").pop() ?? e.pack,
            kind: "hub" as const,
            status,
            startedAt: e.started_at ?? Date.now() / 1000,
            jobs: {},
            jobOrder: [],
            result,
            error,
            phase: e.phase ?? undefined,
            open: status === "running",
          },
        ],
      }))
    } else if (existing.status === "running") {
      patch(key, {
        status,
        phase: e.phase ?? existing.phase,
        ...(result ? { result } : {}),
        ...(error ? { error } : {}),
      })
    }
    if (status === "done" && (!existing || existing.status === "running")) {
      void useHub.getState().refreshInstalled().catch(() => {})
      void refreshCustomPalette()
    }
  }

  const bindWs = () => {
    if (wsBound) return
    wsBound = true
    subscribeWs((ev) => {
      if (ev.type === "hub.install") {
        onHubInstall(ev.data as HubInstallEvent)
        return
      }
      /* agent-side db=hub remove (or another window's uninstall) —
       * no task to mirror, just the two lists it mutated */
      if (ev.type === "hub.uninstall") {
        void useHub.getState().refreshInstalled().catch(() => {})
        void refreshCustomPalette()
        return
      }
      if (ev.type !== "pkg.job") return
      const d = ev.data as {
        type?: string
        job?: PkgJob
        job_id?: string
        line?: string
      } | null
      if (!d || d.type !== "pkg.job") return
      if (d.job) onJob(d.job)
      else if (d.job_id && d.line != null) onLine(d.job_id, d.line)
    })
  }

  return {
    items: [],

    bind: bindWs,

    install: async ({ key, packId, label, kind, version, nodesOnly }) => {
      const existing = get().items.find((t) => t.key === key)
      if (existing?.status === "running") {
        patch(key, { open: true })
        return { task: get().items.find((t) => t.key === key)! }
      }
      track("pack_installed", { pack_id: packId, kind })
      bindWs()
      set((s) => ({
        items: [
          ...s.items.filter((t) => t.key !== key),
          {
            key,
            packId,
            label,
            kind,
            status: "running" as const,
            startedAt: Date.now() / 1000,
            jobs: {},
            jobOrder: [],
            open: true,
          },
        ],
      }))
      try {
        const result =
          kind === "hub"
            ? await api.hubInstall(packId, version, nodesOnly)
            : await api.hubLocalInstall(label)
        patch(key, { status: "done", result })
        void useHub.getState().refreshInstalled().catch(() => {})
        void refreshCustomPalette()
        return {
          task: get().items.find((t) => t.key === key)!,
          result,
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Install failed"
        patch(key, { status: "error", error: msg })
        return {
          task: get().items.find((t) => t.key === key)!,
          error: e,
        }
      }
    },

    setOpen: (key, open) => patch(key, { open }),

    dismiss: (key) =>
      set((s) => ({
        items: s.items.filter((t) => t.key !== key || t.status === "running"),
      })),

    /* SIGTERMs every live job of the task — the backend reports
     * "cancelled" over ws and the install request resolves as a
     * failure, flipping the task to error. */
    cancel: async (key) => {
      const t = get().items.find((i) => i.key === key)
      if (!t) return
      await Promise.allSettled(
        t.jobOrder
          .map((id) => t.jobs[id])
          .filter(
            (j) => j && (j.status === "queued" || j.status === "running"),
          )
          .map((j) => api.pkgCancelJob(j.id)),
      )
    },

    /* Re-fetch each job's stored log — the ws stream is lossy across a
     * backend hiccup, and the job log file is the durable copy. */
    backfill: async (key) => {
      const t = get().items.find((i) => i.key === key)
      if (!t) return
      for (const id of t.jobOrder) {
        try {
          const { job } = await api.pkgJobDetail(id)
          set((s) => ({
            items: s.items.map((task) => {
              if (task.key !== key || !task.jobs[id]) return task
              return {
                ...task,
                jobs: {
                  ...task.jobs,
                  [id]: {
                    ...task.jobs[id],
                    status: job.status,
                    log: job.log ?? task.jobs[id].log,
                  },
                },
              }
            }),
          }))
        } catch {
          /* job pruned (1h TTL) or transient — keep what the stream gave us */
        }
      }
    },
  }
})
