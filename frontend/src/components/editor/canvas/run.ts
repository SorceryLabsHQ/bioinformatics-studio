/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Canvas run controller — the toolbar Run/Stop buttons and each node's
 * ▶ button. Sends the LIVE serialized document (unsaved edits run as
 * seen), tracks the run on the CanvasDoc, and polls the aggregate until
 * terminal. The backend is the truth — this is a viewer; a detached run
 * keeps going if the tab closes (polling just stops).
 */

import {
  api,
  type CampaignRunRow,
  type CampaignTree,
  type OrchRunAggregate,
  type OrchRunRow,
} from "@/lib/api"
import { toast } from "sonner"
import { subscribeWs, type WsEvent } from "@/lib/ws"
import { useExplorer } from "@/stores/explorer"
import { useCanvas, type CanvasRun } from "./store"
import { setNodeUi } from "./ui-state"
import { fileTabId, useWorkbench } from "@/lib/workbench"
import { track } from "@/lib/posthog"
import type { PaneTab } from "@/stores/panes"

export type { CanvasRun }

const TERMINAL = new Set(["completed", "failed", "cancelled"])
const POLL_MS = 600

function nodeRef(tabId: string, nodeId: string): string | undefined {
  return useCanvas
    .getState()
    .docs[tabId]?.model.nodes.find((n) => n.id === nodeId)?.ref
}
/** consecutive poll failures before the run is marked unreachable */
const POLL_GRACE = 10
/** ticks (~600ms each) a settled-but-still-"active" campaign gets before
 * the watch gives up — covers the controller's gap between a leaf going
 * terminal and the next child spawning; a zombie campaign doesn't pin
 * the poll chain forever */
const CAMPAIGN_IDLE_TICKS = 50

// child run_id → console divider — a node re-executed by a campaign
// rerun logs under the CHILD's run dir; when the console's owner flips
// to a rerun this marker precedes the new tail so the swap reads as a
// fresh execution, not a glitch
const rerunMeta = new Map<string, string>()
// tabId → child run_id → last synced status — a settled child merges
// once; a live one re-syncs every tick
const campaignSeen = new Map<string, Map<string, string>>()

// tabId → pending poll timer — one chain per tab, latest run wins
const polls = new Map<string, ReturnType<typeof setTimeout>>()

// tabId → cast sequence — two overlapping casts (full + solo, or a
// double-clicked Run) must settle LAST-STARTED wins: an older cast that
// resolves after a newer one must not re-stamp its run id or poll chain
const castSeq = new Map<string, number>()

export function runActive(run: CanvasRun | undefined): boolean {
  return !!run && !TERMINAL.has(run.status)
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

function setRun(tabId: string, run: CanvasRun | undefined) {
  useCanvas.getState().setRun(tabId, run)
}

function stopPolling(tabId: string) {
  const t = polls.get(tabId)
  if (t !== undefined) {
    clearTimeout(t)
    polls.delete(tabId)
  }
}

/** A node that just transitioned to failed opens its own console — the
 * error headline is what the user needs next, not a silent red dot.
 * Runtime-only: `ui.output_open` is never written, and an explicit
 * close (logsOpen === false, not undefined) is respected — a node's
 * SECOND failure after the user closed it stays closed. */
function autoOpenFailed(
  tabId: string,
  prev: Record<string, string> | undefined,
  nodes: OrchRunAggregate["nodes"]
) {
  const s = useCanvas.getState()
  const doc = s.docs[tabId]
  if (!doc) return
  for (const n of nodes) {
    if (
      n.status === "failed" &&
      prev?.[n.node_id] !== "failed" &&
      doc.logsOpen[n.node_id] === undefined
    ) {
      s.setLogsOpen(tabId, n.node_id, true)
      void refreshNodeLogs(tabId, n.node_id)
    }
    /* orchestration nodes never write their own stdout — the console
     * rolls up the SCOPED children's logs, so when any arrived the
     * card opens itself (nobody guesses a bare terminal icon holds
     * inner output). Same contract as failures: only when the user
     * hasn't made a saved choice; an explicit close stays closed. */
    else if (
      (n.child_log_lines ?? 0) > 0 &&
      doc.logsOpen[n.node_id] === undefined
    ) {
      s.setLogsOpen(tabId, n.node_id, true)
      void refreshNodeLogs(tabId, n.node_id)
    }
  }
}

/** Merge one aggregate read into the doc's run — shared by the poll
 * tick and the post-stop settle (the stop row carries only the run
 * status, never per-node states). No-op if the doc is gone. */
function mergeAggregate(tabId: string, runId: string, agg: OrchRunAggregate) {
  const cur = useCanvas.getState().docs[tabId]
  if (!cur) return
  const prev = cur.run?.nodes
  setRun(tabId, {
    id: runId,
    status: agg.state,
    // merge — a solo cast's aggregate lists only that node; the
    // other cards keep their last-known statuses
    nodes: {
      ...cur.run?.nodes,
      ...Object.fromEntries(agg.nodes.map((n) => [n.node_id, n.status])),
    },
    nodeErrors: {
      ...cur.run?.nodeErrors,
      ...Object.fromEntries(
        agg.nodes
          .filter((n) => n.error?.headline)
          .map((n) => [n.node_id, n.error!.headline!])
      ),
    },
    nodeRuns: {
      ...cur.run?.nodeRuns,
      ...Object.fromEntries(agg.nodes.map((n) => [n.node_id, runId])),
    },
    nodeTimes: {
      ...cur.run?.nodeTimes,
      ...Object.fromEntries(
        agg.nodes.map((n) => [
          n.node_id,
          { started_at: n.started_at, ended_at: n.ended_at },
        ])
      ),
    },
    logs: cur.run?.logs ?? {},
    outputs: cur.run?.outputs,
    elapsed_s: agg.elapsed_s,
    /* a failed run carries the first failed node's headline on
     * run.error (supervisor lifts it at the terminal transition) —
     * the ProblemsPopover's "Errors" section reads this field */
    error: agg.run.error?.headline
      ? String(agg.run.error.headline)
      : cur.run?.error,
  })
  autoOpenFailed(tabId, prev, agg.nodes)
}

/** The campaign row owning a run, if any — a runbook with an optimize
 * router gets one at cast time (campaign.maybe_spawn). */
async function findCampaign(rootRunId: string): Promise<string | null> {
  try {
    const { campaigns } = await api.orchCampaigns()
    return campaigns.find((c) => c.root_run_id === rootRunId)?.id ?? null
  } catch {
    return null
  }
}

/** Console divider for a rerun — which node it restarted from and the
 * overrides the router pinned, e.g.
 * `── rerun d2 · from mol · mol.value="c1ccncc1" ──` */
function rerunLabel(r: CampaignRunRow): string {
  const changes = Array.isArray(r.delta?.changes)
    ? (r.delta!.changes as { target?: unknown; to?: unknown }[])
        .map((c) => `${String(c.target ?? "?")}=${JSON.stringify(c.to)}`)
        .join(" ")
    : ""
  return `── rerun d${r.depth}${
    r.from_node ? ` · from ${r.from_node}` : ""
  }${changes ? ` · ${changes}` : ""} ──`
}

/** Fold one child run's aggregate into the doc's run view: the child
 * only covers the cone it re-executed (cast_from's sub-plan), so each
 * listed node flips status and gets its console re-pointed at the
 * child's log — the card visibly runs again. Ancestors the child
 * resumed aren't in its aggregate and keep the parent's coverage. */
function mergeChildAggregate(
  tabId: string,
  childId: string,
  agg: OrchRunAggregate
) {
  const cur = useCanvas.getState().docs[tabId]
  if (!cur?.run) return
  const prev = cur.run.nodes
  setRun(tabId, {
    ...cur.run,
    nodes: {
      ...cur.run.nodes,
      ...Object.fromEntries(agg.nodes.map((n) => [n.node_id, n.status])),
    },
    nodeErrors: {
      ...cur.run.nodeErrors,
      ...Object.fromEntries(
        agg.nodes
          .filter((n) => n.error?.headline)
          .map((n) => [n.node_id, n.error!.headline!])
      ),
    },
    nodeRuns: {
      ...cur.run.nodeRuns,
      ...Object.fromEntries(agg.nodes.map((n) => [n.node_id, childId])),
    },
    nodeTimes: {
      ...cur.run.nodeTimes,
      ...Object.fromEntries(
        agg.nodes.map((n) => [
          n.node_id,
          { started_at: n.started_at, ended_at: n.ended_at },
        ])
      ),
    },
  })
  autoOpenFailed(tabId, prev, agg.nodes)
}

/** One campaign-tree sync — merges each child's aggregate into the run
 * view and refreshes open consoles on re-covered nodes. Returns whether
 * the campaign still has work in flight (`busy`) and whether the
 * controller is still alive (`active`). */
async function syncCampaign(
  tabId: string,
  rootRunId: string,
  cid: string
): Promise<{ busy: boolean; active: boolean }> {
  let tree: CampaignTree
  try {
    tree = await api.orchCampaign(cid)
  } catch {
    return { busy: false, active: false }
  }
  const seen = campaignSeen.get(tabId) ?? new Map<string, string>()
  campaignSeen.set(tabId, seen)
  const open = useCanvas.getState().docs[tabId]?.logsOpen ?? {}
  let busy = false
  // oldest → newest so a node re-run by several children lands on the
  // LATEST one's coverage
  const rows = tree.runs
    .filter((r) => !r.run_id.startsWith("pending_") && r.run_id !== rootRunId)
    .sort((a, b) => a.depth - b.depth || a.iteration - b.iteration)
  for (const r of rows) {
    if (!TERMINAL.has(r.status)) busy = true
    // a settled child merged once is done — its log file won't change
    if (TERMINAL.has(r.status) && seen.get(r.run_id) === r.status) continue
    seen.set(r.run_id, r.status)
    rerunMeta.set(r.run_id, rerunLabel(r))
    let agg: OrchRunAggregate
    try {
      agg = await api.orchRun(r.run_id)
    } catch {
      continue
    }
    // a newer cast replaced the view mid-sync — stop merging into it
    const cur = useCanvas.getState().docs[tabId]
    if (!cur?.run || cur.run.id !== rootRunId) return { busy: false, active: false }
    mergeChildAggregate(tabId, r.run_id, agg)
    for (const n of agg.nodes)
      if (open[n.node_id] && n.status !== "queued")
        void refreshNodeLogs(tabId, n.node_id)
  }
  return { busy, active: tree.campaign.status === "active" }
}

function poll(tabId: string, runId: string) {
  stopPolling(tabId)
  const t0 = Date.now()
  let misses = 0
  // undefined → not looked up yet (only worth it once the run is
  // terminal — that's when campaign children can exist); null → none
  let campaignId: string | null | undefined
  let campaignIdle = 0
  const tick = async () => {
    try {
      const agg = await api.orchRun(runId)
      misses = 0
      const d = useCanvas.getState().docs[tabId]
      // doc may be gone (tab closed) — drop the chain silently; a stale
      // run's in-flight tick must not merge into a newer cast's view
      if (!d) {
        polls.delete(tabId)
        return
      }
      if (d.run?.id !== runId) return
      mergeAggregate(tabId, runId, agg)
      // live log tail for nodes whose console is open — including the
      // terminal tick, so the final lines land before polling stops
      const open = useCanvas.getState().docs[tabId]?.logsOpen ?? {}
      for (const n of agg.nodes) {
        if (open[n.node_id] && n.status !== "queued")
          void refreshNodeLogs(tabId, n.node_id)
      }
      if (TERMINAL.has(agg.state)) {
        const duration_s = Math.round((Date.now() - t0) / 1000)
        track("flow_run_finished", {
          status: agg.state,
          stage: "run",
          duration_s,
        })
        // Teach RUNE whether this graph actually ran — joins against
        // the canvas snapshot by runbook id. Fire-and-forget.
        try {
          const cur = useCanvas.getState().docs[tabId]
          const model = cur?.model
          const runeCfg = (model?.schema_hints?.rune ?? {}) as {
            enabled?: boolean
          }
          if (model?.id && runeCfg.enabled !== false) {
            const runeStatus =
              agg.state === "completed"
                ? "success"
                : agg.state === "cancelled"
                  ? "cancelled"
                  : "failed"
            void api
              .runeExecution({
                canvas_id: String(model.id),
                status: runeStatus,
                runtime_s: duration_s,
                error: cur?.run?.error ?? null,
                meta: {
                  run_id: runId,
                  node_statuses: cur?.run?.nodes ?? {},
                  outputs: cur?.run?.outputs ?? {},
                },
              })
              .catch(() => {})
          }
        } catch {
          /* ignore */
        }
        // the run is done, but an optimize router may own a campaign —
        // children re-execute cones as their own runs; keep watching so
        // re-run nodes stream their new logs and statuses again
        if (campaignId === undefined) campaignId = await findCampaign(runId)
        if (campaignId) {
          const { busy, active } = await syncCampaign(tabId, runId, campaignId)
          if (busy) campaignIdle = 0
          else campaignIdle++
          if (busy || (active && campaignIdle < CAMPAIGN_IDLE_TICKS)) {
            polls.set(tabId, setTimeout(tick, POLL_MS))
            return
          }
        }
        polls.delete(tabId)
        return
      }
    } catch (e) {
      // a dead backend mustn't strand the run in "running" forever —
      // retry through the grace window, then surface the disconnect
      if (++misses >= POLL_GRACE) {
        polls.delete(tabId)
        const cur = useCanvas.getState().docs[tabId]
        if (cur)
          setRun(tabId, {
            ...(cur.run ?? { nodes: {}, logs: {} }),
            id: runId,
            status: "unreachable",
            error: `lost the run: ${errMsg(e)}`,
          })
        return
      }
    }
    polls.set(tabId, setTimeout(tick, POLL_MS))
  }
  polls.set(tabId, setTimeout(tick, POLL_MS))
}

async function cast(
  tab: PaneTab,
  send: (ws: string, path: string, doc: unknown) => Promise<OrchRunRow>,
  solo?: string
): Promise<void> {
  const s = useCanvas.getState()
  const doc = s.docs[tab.id]
  if (!doc || doc.broken) return
  if (!tab.ws || !tab.path) {
    setRun(tab.id, {
      id: "",
      status: "failed",
      nodes: {},
      logs: {},
      error: "only workspace files can run",
    })
    return
  }
  const text = s.serialize(tab.id)
  if (text == null) return
  track("flow_run_started", { solo: !!solo, node_ref: solo ? nodeRef(tab.id, solo) : undefined })
  // a solo cast resets ONLY that node's view — other cards keep their
  // statuses, logs and error headlines from the run that produced them
  const prior = solo ? doc.run : undefined
  const nodes = { ...(prior?.nodes ?? {}) }
  const logs = { ...(prior?.logs ?? {}) }
  const nodeRuns = { ...(prior?.nodeRuns ?? {}) }
  const nodeErrors = { ...(prior?.nodeErrors ?? {}) }
  const nodeTimes = { ...(prior?.nodeTimes ?? {}) }
  const outputs = { ...(prior?.outputs ?? {}) }
  if (solo) {
    nodes[solo] = "queued"
    delete logs[solo]
    delete nodeErrors[solo]
    delete nodeTimes[solo]
    delete outputs[solo]
  }
  const base = { nodes, logs, nodeRuns, nodeErrors, nodeTimes, outputs }
  const seq = (castSeq.get(tab.id) ?? 0) + 1
  castSeq.set(tab.id, seq)
  setRun(tab.id, { id: "", status: "starting", ...base })
  const stale = () => castSeq.get(tab.id) !== seq
  try {
    const run = await send(tab.ws, tab.path, JSON.parse(text))
    if (stale()) return            // a newer cast started — it wins
    if (solo) nodeRuns[solo] = run.id
    setRun(tab.id, { id: run.id, status: run.status, ...base, nodeRuns })
    poll(tab.id, run.id)
  } catch (e) {
    if (stale()) return
    // a refused cast (400 compile error, 404, …) never produced a
    // run — the optimistic queued mark would sit on the card forever;
    // the error belongs on the run status where the console shows it
    track("flow_run_finished", { status: "failed", stage: "cast" })
    if (solo) delete nodes[solo]
    setRun(tab.id, {
      id: "",
      status: "failed",
      ...base,
      nodes,
      error: errMsg(e),
    })
  }
}

/** Toolbar Run — the whole graph, dependency order. */
export function castTab(tab: PaneTab): Promise<void> {
  return cast(tab, api.castRunbook)
}

/** Per-node ▶ — solo node, inputs from a same-plan prior run or pins. */
export function castTabNode(tab: PaneTab, nodeId: string): Promise<void> {
  return cast(
    tab,
    (ws, path, doc) => api.castRunbookNode(ws, path, nodeId, doc),
    nodeId
  )
}

/** Same as castTabNode when only the tab id is at hand (node cards). */
export function castNodeById(tabId: string, nodeId: string): Promise<void> {
  const tab = useWorkbench.getState().getTab(tabId)
  if (!tab) return Promise.resolve()
  return castTabNode(tab, nodeId)
}

/** Node-card twin of the toolbar Stop — stops this doc's live run row
 * (a solo node cast IS a run; cancelling it kills the node's process).
 * Idempotent server-side; no-ops when nothing is running. */
export function stopNodeRunById(tabId: string): Promise<void> {
  const tab = useWorkbench.getState().getTab(tabId)
  if (!tab) return Promise.resolve()
  return stopTabRun(tab)
}

/** Toolbar Stop — idempotent on the backend. The stop row only carries
 * the aggregate status; the per-node marks (which drive each card's
 * run/stop button and status dot) need one more aggregate read or a
 * node stuck in "running" keeps showing Stop forever. If that read
 * fails, still flip live marks to the terminal status so cards unstick. */
export async function stopTabRun(tab: PaneTab): Promise<void> {
  const run = useCanvas.getState().docs[tab.id]?.run
  if (!run?.id) return
  try {
    const row = await api.stopOrchRun(run.id)
    if (TERMINAL.has(row.status)) stopPolling(tab.id)
    try {
      mergeAggregate(tab.id, run.id, await api.orchRun(run.id))
    } catch {
      const nodes = { ...run.nodes }
      for (const k of Object.keys(nodes))
        if (nodes[k] === "running" || nodes[k] === "queued")
          nodes[k] = row.status
      setRun(tab.id, { ...run, status: row.status, nodes })
    }
  } catch (e) {
    setRun(tab.id, { ...run, error: errMsg(e) })
  }
}

/** Toolbar Reset — wipe local view state immediately, then delete EVERY
 * run this runbook has produced AT THE SOURCE (backend rows + on-disk
 * logs/artifacts), via the bulk path-scoped delete. Deleting only the
 * ids this doc happens to know leaves older runs in `runs_for`, which
 * a reopened console re-adopts — the "reset" resurrects. Local wipe is
 * synchronous so the user sees the reset now, not after the round trip.
 * If the backend call fails (409 live run, dead backend) every run the
 * backend still lists gets buried so adoption can't resurrect it. */
export function resetTabRun(tab: PaneTab): void {
  const s = useCanvas.getState()
  const doc = s.docs[tab.id]
  if (!doc) return
  s.resetCanvas(tab.id)
  // an unsaved doc has no ws/path — and no backend runs to delete
  if (!tab.ws || !tab.path) return
  const { ws, path } = tab
  void api.deleteOrchRunsFor(ws, path).catch(async () => {
    try {
      const { runs } = await api.orchRunsFor(ws, path, 20)
      if (runs.length)
        s.buryRunIds(
          tab.id,
          runs.map((r) => r.id)
        )
    } catch {
      /* backend unreachable — the ids resetCanvas already buried hold */
    }
    toast.warning("Backend reset failed — cleared locally")
  })
}

/** Backend-initiated run lifecycle — the agent's runbook_op cast/reset,
 * or another window's buttons. `run.cast` adopts the new run into an
 * open canvas (latest cast wins the view, same as the local Run
 * button) and starts the poll chain so statuses/logs stream live.
 * `run.deleted` buries the id everywhere it shows so no console
 * re-adopts it; the doc displaying it gets the Reset button's wipe. */
export function subscribeRunSync(): () => void {
  return subscribeWs((ev: WsEvent) => {
    if (ev.type === "run.cast") {
      const d = ev.data as { run_id?: string; runbook?: string } | null
      const runId = d?.run_id
      const abs = d?.runbook
      if (!runId || !abs) return
      // the event carries the ABSOLUTE path — map it back to a
      // workspace tab via the explorer's folder roots
      const folder = useExplorer
        .getState()
        .workspaces.find(
          (w) => w.path && abs.startsWith(
            w.path.endsWith("/") ? w.path : w.path + "/")
        )
      if (!folder) return
      const rel = abs.slice(
        folder.path.endsWith("/") ? folder.path.length
                                  : folder.path.length + 1)
      const tabId = fileTabId(folder.id, rel)
      const doc = useCanvas.getState().docs[tabId]
      // no canvas doc → tab isn't open; buried → a reset followed the
      // cast and must not un-bury it; same id → our own cast, polling
      // already runs
      if (!doc || doc.run?.id === runId ||
          (doc.resetRunIds ?? []).includes(runId)) return
      void adoptCast(tabId, runId)
      return
    }
    if (ev.type === "canvas_sync") {
      // the backend's canvas_apply already wrote the file — files.changed
      // carries the bytes (clean tabs reload, dirty merge on save). What
      // no other event carries is WHICH nodes the agent touched — stamp
      // the ✦ ring so the edit is attributed on the open canvas
      const d = ev.data as { path?: string; touched?: string[] } | null
      const abs = d?.path
      if (!abs || !d?.touched?.length) return
      const folder = useExplorer
        .getState()
        .workspaces.find(
          (w) => w.path && abs.startsWith(
            w.path.endsWith("/") ? w.path : w.path + "/")
        )
      if (!folder) return
      const rel = abs.slice(
        folder.path.endsWith("/") ? folder.path.length
                                  : folder.path.length + 1)
      useCanvas.getState().markAgentTouched(fileTabId(folder.id, rel), d.touched)
      return
    }
    if (ev.type !== "run.deleted") return
    const id = (ev.data as { run_id?: string } | null)?.run_id
    if (!id) return
    const s = useCanvas.getState()
    for (const [tabId, doc] of Object.entries(s.docs)) {
      if (doc.run?.id === id) {
        s.resetCanvas(tabId)
        continue
      }
      const nodeRuns: Record<string, string> = doc.run?.nodeRuns ?? {}
      if (!Object.values(nodeRuns).includes(id)) continue
      s.buryRunIds(tabId, [id])
      if (doc.run)
        setRun(tabId, {
          ...doc.run,
          nodeRuns: Object.fromEntries(
            Object.entries(nodeRuns).filter(([, v]) => v !== id)
          ),
        })
    }
  })
}

/** Fetch the aggregate for a run cast elsewhere (agent, scheduler,
 * another window) and point this doc's view + poll chain at it —
 * open consoles re-tail the new run's logs on the first merge. */
async function adoptCast(tabId: string, runId: string): Promise<void> {
  try {
    const agg = await api.orchRun(runId)
    const doc = useCanvas.getState().docs[tabId]
    if (!doc || doc.run?.id === runId) return // landed already (race)
    mergeAggregate(tabId, runId, agg)
    if (TERMINAL.has(agg.state)) return
    poll(tabId, runId)
    for (const n of agg.nodes) {
      if (doc.logsOpen[n.node_id] && n.status !== "queued")
        void refreshNodeLogs(tabId, n.node_id)
    }
  } catch {
    /* run deleted between cast and fetch — nothing to show */
  }
}

/** Node log console toggle — open fetches the tail immediately.
 * sys:data nodes never open one: their "value" is the constant the
 * user typed; there is no execution to watch. */
export async function toggleNodeLogs(
  tabId: string,
  nodeId: string,
  /** persist:false = automatic open (mount / hydration) — the file keeps
   * "no saved choice"; only a real user toggle writes `ui.output_open` */
  opts: { persist?: boolean } = {}
): Promise<void> {
  const s = useCanvas.getState()
  const doc = s.docs[tabId]
  if (!doc) return
  const node = doc.model.nodes.find((n) => n.id === nodeId)
  if (node?.ref.startsWith("sys:data:")) return
  const open = !doc.logsOpen[nodeId]
  s.setLogsOpen(tabId, nodeId, open)
  if (opts.persist !== false) setNodeUi(tabId, nodeId, { output_open: open })
  if (open) await refreshNodeLogs(tabId, nodeId)
}

/** Adopt the runbook's latest run when the doc has none. The run view is
 * ephemeral (page reload / tab reopen drops it), but the backend keeps
 * every run — opening a console on a doc with no live run reattaches to
 * the newest one so its logs are still reachable. Returns the run id,
 * or null when there's nothing to adopt. */
async function adoptLatestRun(tabId: string): Promise<string | null> {
  const cur = useCanvas.getState().docs[tabId]
  if (cur?.run?.id) return cur.run.id
  const tab = useWorkbench.getState().getTab(tabId)
  if (!tab?.ws || !tab.path) return null
  try {
    const buried = new Set(cur?.resetRunIds ?? [])
    // a run the user reset away must not be re-adopted — skip buried
    // ids; a run newer than every reset (another window, a new cast)
    // still attaches
    const { runs } = await api.orchRunsFor(tab.ws, tab.path, 5)
    const latest = runs.find((r) => !buried.has(r.id))
    if (!latest) return null
    const agg = await api.orchRun(latest.id)
    // another adoption may have landed first — last write wins, same data
    setRun(tabId, {
      id: latest.id,
      status: agg.state,
      nodes: Object.fromEntries(
        agg.nodes.map((n) => [n.node_id, n.status])
      ),
      nodeErrors: Object.fromEntries(
        agg.nodes
          .filter((n) => n.error?.headline)
          .map((n) => [n.node_id, n.error!.headline!])
      ),
      nodeRuns: Object.fromEntries(agg.nodes.map((n) => [n.node_id, latest.id])),
      nodeTimes: Object.fromEntries(
        agg.nodes.map((n) => [
          n.node_id,
          { started_at: n.started_at, ended_at: n.ended_at },
        ])
      ),
      logs: useCanvas.getState().docs[tabId]?.run?.logs ?? {},
      outputs: useCanvas.getState().docs[tabId]?.run?.outputs,
    })
    return latest.id
  } catch {
    return null
  }
}

/** Tail fetch for one node's console; with no run on the doc, adopts the
 * runbook's latest run first. A stale response (a newer run replaced
 * this one mid-flight) is dropped, a failed one keeps what's shown
 * rather than blanking the console. */
export async function refreshNodeLogs(
  tabId: string,
  nodeId: string
): Promise<void> {
  // nodeRuns → the run that last covered THIS node. After a solo cast
  // the doc's run.id is the solo run — fetching a node it never ran
  // returns empty and would blank a good console.
  const run = useCanvas.getState().docs[tabId]?.run
  let runId = run?.nodeRuns?.[nodeId] ?? run?.id ?? ""
  if (!runId) runId = (await adoptLatestRun(tabId)) ?? ""
  if (!runId) return
  try {
    const [res, outs] = await Promise.all([
      api.orchNodeLogs(runId, nodeId, { tail: true }),
      api.orchNodeOutputs(runId, nodeId).catch(() => null),
    ])
    // a newer run may have replaced this node's coverage mid-flight —
    // only drop the result if the CURRENT owner changed too
    const cur = useCanvas.getState().docs[tabId]?.run
    if ((cur?.nodeRuns?.[nodeId] ?? cur?.id) !== runId) return
    // a rerun-owned console shows the divider first — the tail that
    // follows is the NEW execution's, which the marker makes explicit
    const marker = rerunMeta.get(runId)
    useCanvas.getState().setNodeLogs(
      tabId,
      nodeId,
      marker ? [marker, ...res.lines] : res.lines
    )
    if (outs) useCanvas.getState().setNodeOutputs(tabId, nodeId, outs.outputs)
  } catch {
    /* keep the current console */
  }
}
