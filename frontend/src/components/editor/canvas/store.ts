/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Canvas store — one CanvasDoc per open `.runbook` tab. The model is the
 * truth; every mutation is an op batch pushed through applyOps, serialized
 * to text and handed to the workbench — so dirty flags, hot-exit backups,
 * the close-guard and conflict handling all come for free.
 *
 * Agent seam: `canvasApply` / `canvasRead` are THE agent surface onto the
 * graph — same ops, same validation, structured results + touched ids so
 * an agent never re-reads the whole graph. */

import { create } from "zustand"
import {
  emptyRunbook,
  parseRunbook,
  serializeRunbook,
  splitRef,
  RunbookParseError,
  type Runbook,
  type RunbookEdge,
  type RunbookNode,
  type RunbookView,
} from "./model/types"
import { applyOps, type GraphOp, type OpError, type OpResult } from "./model/ops"
import { validateGraph, type Issue } from "./model/validate"
import { api, type OrchNodeOutput } from "@/lib/api"
import { fileTabId, useWorkbench } from "@/lib/workbench"

export const NODE_DRAG_MIME = "application/x-sorcery-node"
/** explorer file/folder drag — {ws, path, title, dir?} */
export const FILE_DRAG_MIME = "application/x-sorcery-file"
/** package-manager env drag — {id, path, name, manager} */
export const ENV_DRAG_MIME = "application/x-sorcery-env"
/** how long an agent-touched node keeps its ✦ ring */
export const AGENT_RING_MS = 4000

/** per-doc run view — written by the run controller (run.ts); id "" with
 *  status "starting"/"failed" covers the cast round-trip and compile
 *  rejections before a run row exists. Ephemeral viewer state. */
export interface CanvasRun {
  id: string
  status: string
  /** node_id → node_run status — the per-card state indicator */
  nodes: Record<string, string>
  /** node_id → failure headline — shown in the console when a node
   *  fails before producing output (dispatch/codegen errors write no
   *  stdout, so without this the console just says "no output yet") */
  nodeErrors?: Record<string, string>
  /** node_id → the run id that last covered it — a solo cast switches
   *  run.id to the new run, but other nodes' statuses/logs still belong
   *  to an EARLIER run; console fetches must use this per-node run, not
   *  the doc's current one (a run that never ran the node returns empty
   *  and would blank its console) */
  nodeRuns?: Record<string, string>
  /** node_id → stdout tail lines — fetched while the node's logs are
   *  open (live-refreshes until the node settles) */
  logs: Record<string, string[]>
  /** node_id → committed outputs — fetched alongside the log tail so an
   *  open console can render values; per-node like `logs`/`nodeRuns` —
   *  a solo cast clears only its own entry */
  outputs?: Record<string, OrchNodeOutput[]>
  /** node_id → attempt timing — the status pill above the card shows
   *  elapsed (live while running, final when ended); absent while the
   *  node is still queued */
  nodeTimes?: Record<string, { started_at?: string | null; ended_at?: string | null }>
  elapsed_s?: number | null
  error?: string
}

export interface CanvasDoc {
  /** last text ingested or emitted — the identity guard for external
   * reloads (baseline/backup text differing from this = reparse) */
  text: string
  model: Runbook
  /** canvas viewport — serialized into the file's `view`, never undoable */
  view: RunbookView
  selected: string[]
  undo: GraphOp[][]
  redo: GraphOp[][]
  /** errors from the most recent apply — surfaced in the chrome */
  errors: OpError[]
  /** nodes last touched by an agent op → ✦ rings; nodeId → timestamp */
  agentTouched: Record<string, number>
  /** nodes whose log console is expanded. Runtime mirror of the saved
   * `ui.output_open` choice: an explicit value in the file wins on
   * ingest; nodes with no saved choice keep whatever auto-open did. */
  logsOpen: Record<string, boolean>
  /** Quiet view-state (collapse / Output) the file doesn't have yet.
   * Present = a silent save is pending or in flight; the strings are
   * stale buffer texts ingest must ignore meanwhile (a remount or a
   * lagging effect re-feeding the pre-toggle text would otherwise
   * reparse it and wipe the toggle). */
  uiPending?: string[]
  /** bumped on every quiet change — the writer compares it across an
   * await to tell "my write covered everything" from "more arrived" */
  uiRev: number
  /** latest run of this doc — ephemeral viewer state, survives
   * re-ingest/undo so the chrome and node cards keep tracking it */
  run?: CanvasRun
  /** run ids the user reset away — adoptLatestRun skips these so a
   *  reset console can't resurrect a discarded run's logs */
  resetRunIds?: string[]
  /** file didn't parse — canvas renders the error, never clobbers it */
  broken?: string
}

const UNDO_CAP = 200

interface ApplyOpts {
  /** agent ops tag touched nodes for the ✦ indicator */
  origin?: "user" | "agent"
}

export interface CanvasApplyReport {
  applied: OpResult[]
  rejected: { op: GraphOp; error: OpError }[]
  touched: string[]
  /** the whole batch couldn't run — parse failure on a closed file,
   *  etag conflict, missing doc. Distinct from per-op rejections. */
  fatal?: OpError
}

interface CanvasState {
  docs: Record<string, CanvasDoc>

  /** text → doc. Reparses when the text isn't ours (external reload,
   * backup restore, revert). Parse failure → doc.broken. */
  ingest: (tabId: string, text: string) => void
  dispose: (tabId: string) => void
  /** open file was renamed — the doc (model, undo stack, run view)
   *  follows the file to its new tab id */
  retarget: (oldTabId: string, newTabId: string) => void
  apply: (tabId: string, ops: GraphOp[], opts?: ApplyOpts) => CanvasApplyReport
  undo: (tabId: string) => void
  redo: (tabId: string) => void
  select: (tabId: string, ids: string[]) => void
  setView: (tabId: string, view: RunbookView) => void
  /** doc-level env defaults (the toolbar's interpreter select) — a real
   * doc field: serializes to the file and dirties it like an op does */
  setDocEnv: (tabId: string, env: Record<string, unknown> | null) => void
  /** doc meta fields (author/tags/description…) — same non-op path as
   * setDocEnv: merges into model.meta, serializes, dirties the file */
  setDocMeta: (tabId: string, meta: Record<string, unknown>) => void
  /** doc schema_hints (execution_mode, experimental…) — same non-op
   * path as setDocMeta: merges in, serializes, dirties the file */
  setDocHints: (tabId: string, hints: Record<string, unknown>) => void
  /** log console open/close — UI state, not a model op */
  setLogsOpen: (tabId: string, nodeId: string, open: boolean) => void
  /** run controller writes — viewer state, never an op */
  setRun: (tabId: string, run: CanvasRun | undefined) => void
  /** log tail write for one node — viewer state, never an op */
  setNodeLogs: (tabId: string, nodeId: string, lines: string[]) => void
  setNodeOutputs: (tabId: string, nodeId: string, outputs: OrchNodeOutput[]) => void
  /** wipe every run artifact — statuses, logs, outputs, open consoles,
   *  doc errors. Model/undo/text untouched: the graph isn't run state */
  resetCanvas: (tabId: string) => void
  /** Mark run ids as reset-away so adoptLatestRun skips them — used
   * when the backend delete fails and the runs may still exist. */
  buryRunIds: (tabId: string, ids: string[]) => void
  /** canonical file text — the save path bakes in the live view */
  serialize: (tabId: string) => string | null
  /** Align the doc with the text that actually won (saved bytes, or the
   * live buffer text when a write didn't land). Realigns
   * meta.modified + view into the model — an op-emitted text must
   * reproduce the saved bytes exactly or undo-to-baseline can never
   * satisfy the dirty check after a save. */
  markSaved: (tabId: string, text: string) => void
  /** Patch a node's persisted view state (`ui.collapsed` / `ui.output_open`).
   * Not an op: no undo step, never marks a clean file dirty on its own.
   *  "quiet" — file was clean; the caller must persist (ui-state.ts)
   *  "dirty" — file had unsaved edits; the change joined that text
   *  "noop"  — nothing changed / unknown node / broken doc */
  patchNodeUi: (
    tabId: string,
    nodeId: string,
    patch: {
      collapsed?: boolean
      output_open?: boolean
      plugs_in?: string[]
      plugs_out?: string[]
      collapsed_groups?: string[]
    }
  ) => "quiet" | "dirty" | "noop"
  /** the quiet change at `rev` is on disk (or moot) — stop shadowing */
  clearUiPending: (tabId: string, rev: number) => void
  /** more texts the pending write has made stale */
  shadowText: (tabId: string, text: string) => void
  /** the backend's canvas_apply writes the file itself, so a doc's agent
   * markers can't ride apply() — the canvas_sync event names the touched
   * nodes and this stamps the same ✦ ring rawApply would */
  markAgentTouched: (tabId: string, ids: string[]) => void
}

function emptyDoc(text: string): CanvasDoc {
  let model: Runbook
  let broken: string | undefined
  try {
    model = parseRunbook(text)
  } catch (e) {
    model = emptyRunbook()
    broken = e instanceof RunbookParseError ? e.message : String(e)
  }
  return {
    text,
    model,
    view: model.view,
    selected: [],
    undo: [],
    redo: [],
    errors: [],
    agentTouched: {},
    logsOpen: {},
    uiRev: 0,
    broken,
  }
}

export const useCanvas = create<CanvasState>((set, get) => {
  const patchDoc = (tabId: string, patch: Partial<CanvasDoc>) =>
    set((s) => {
      const doc = s.docs[tabId]
      if (!doc) return s
      return { docs: { ...s.docs, [tabId]: { ...doc, ...patch } } }
    })

  /** run ops without pushing an undo batch; returns the inverse so the
   * caller decides whether it becomes the undo (or redo) stack entry */
  const rawApply = (
    tabId: string,
    ops: GraphOp[],
    origin?: "user" | "agent"
  ): CanvasApplyReport & { inverse: GraphOp[] } => {
    const doc = get().docs[tabId]
    if (!doc || doc.broken) {
      return { applied: [], rejected: [], touched: [], inverse: [] }
    }
    const res = applyOps(doc.model, ops)
    const rejected = res.results
      .filter((r): r is OpResult & { error: OpError } => !r.ok)
      .map((r) => ({ op: r.op, error: r.error }))
    if (res.model !== doc.model) {
      // the model IS the document — serialize into the backup/dirty
      // pipeline so canvas edits behave exactly like typed text
      const text = serializeRunbook(res.model)
      useWorkbench.getState().noteEdit(tabId, text)
      patchDoc(tabId, {
        model: res.model,
        text,
        errors: rejected.map((r) => r.error),
      })
    } else {
      patchDoc(tabId, { errors: rejected.map((r) => r.error) })
    }
    if (origin === "agent" && res.touched.length) {
      const now = Date.now()
      const agentTouched = { ...get().docs[tabId].agentTouched }
      for (const id of res.touched) agentTouched[id] = now
      patchDoc(tabId, { agentTouched })
      // expire the ✦ ring — without this it sticks until the next doc
      // mutation, so "agent working" would linger forever on idle docs
      setTimeout(() => {
        const d = get().docs[tabId]
        if (!d) return
        const cutoff = Date.now() - AGENT_RING_MS
        const entries = Object.entries(d.agentTouched)
        const live = entries.filter(([, t]) => t >= cutoff)
        if (live.length !== entries.length)
          patchDoc(tabId, { agentTouched: Object.fromEntries(live) })
      }, AGENT_RING_MS + 100)
    }
    return {
      applied: res.results.filter((r) => r.ok),
      rejected,
      touched: res.touched,
      inverse: res.inverse,
    }
  }

  return {
    docs: {},

    ingest: (tabId, text) => {
      const doc = get().docs[tabId]
      if (doc && doc.text === text) return
      // a quiet toggle is still being written: the incoming text is the
      // pre-toggle one (remount / lagging effect), not a real external
      // change — reparsing it would silently undo the toggle
      if (doc?.uiPending?.includes(text)) return
      const next = emptyDoc(text)
      if (doc) {
        /* ephemeral viewer state survives a reparse — a save or
         * file-sync must not drop the run view, open consoles, or the
         * reset-buried ids (losing those resurrected backend runs the
         * user had just reset away). Undo/redo/errors DO reset: ops
         * keyed to the old text can't apply cleanly. */
        next.run = doc.run
        next.resetRunIds = doc.resetRunIds
        // an explicit Output choice in the incoming file wins (another
        // window / a reload); nodes with none keep what auto-open did
        const logsOpen = { ...doc.logsOpen }
        for (const n of next.model.nodes)
          if (typeof n.ui.output_open === "boolean") logsOpen[n.id] = n.ui.output_open
        next.logsOpen = logsOpen
        next.selected = doc.selected
        next.agentTouched = doc.agentTouched
        next.uiRev = doc.uiRev
      }
      set((s) => ({ docs: { ...s.docs, [tabId]: next } }))
    },

    dispose: (tabId) =>
      set((s) => {
        const { [tabId]: _gone, ...docs } = s.docs
        return { docs }
      }),

    retarget: (oldTabId, newTabId) =>
      set((s) => {
        const doc = s.docs[oldTabId]
        if (!doc || oldTabId === newTabId) return s
        const docs = { ...s.docs, [newTabId]: doc }
        delete docs[oldTabId]
        return { docs }
      }),

    apply: (tabId, ops, opts) => {
      const doc = get().docs[tabId]
      if (!doc || doc.broken) return { applied: [], rejected: [], touched: [] }
      const report = rawApply(tabId, ops, opts?.origin)
      if (report.inverse.length)
        patchDoc(tabId, {
          undo: [...doc.undo.slice(-(UNDO_CAP - 1)), report.inverse],
          redo: [],
        })
      return report
    },

    undo: (tabId) => {
      const doc = get().docs[tabId]
      if (!doc || !doc.undo.length) return
      const batch = doc.undo[doc.undo.length - 1]
      // inverting the inverse batch yields the forward ops — redo stack
      const res = rawApply(tabId, batch)
      patchDoc(tabId, {
        undo: doc.undo.slice(0, -1),
        redo: [...doc.redo, res.inverse],
      })
    },

    redo: (tabId) => {
      const doc = get().docs[tabId]
      if (!doc || !doc.redo.length) return
      const batch = doc.redo[doc.redo.length - 1]
      const res = rawApply(tabId, batch)
      patchDoc(tabId, {
        redo: doc.redo.slice(0, -1),
        undo: [...doc.undo, res.inverse],
      })
    },

    select: (tabId, ids) => {
      const doc = get().docs[tabId]
      if (
        doc &&
        doc.selected.length === ids.length &&
        doc.selected.every((id) => ids.includes(id))
      )
        return
      patchDoc(tabId, { selected: ids })
    },

    patchNodeUi: (tabId, nodeId, patch) => {
      const doc = get().docs[tabId]
      if (!doc || doc.broken) return "noop"
      const i = doc.model.nodes.findIndex((n) => n.id === nodeId)
      if (i < 0) return "noop"
      const cur = doc.model.nodes[i]
      const ui = { ...cur.ui }
      // collapsed:false is the default → the key is removed, not written
      if ("collapsed" in patch) {
        if (patch.collapsed) ui.collapsed = true
        else delete ui.collapsed
      }
      if (typeof patch.output_open === "boolean") ui.output_open = patch.output_open
      // plug lists: an empty array means "nothing plugged" → the key
      // drops out so untouched nodes stay byte-identical
      if ("plugs_in" in patch) {
        if (patch.plugs_in?.length) ui.plugs_in = patch.plugs_in
        else delete ui.plugs_in
      }
      if ("plugs_out" in patch) {
        if (patch.plugs_out?.length) ui.plugs_out = patch.plugs_out
        else delete ui.plugs_out
      }
      // collapsed param groups — same convention: empty means nothing
      // folded, the key drops out
      if ("collapsed_groups" in patch) {
        if (patch.collapsed_groups?.length) ui.collapsed_groups = patch.collapsed_groups
        else delete ui.collapsed_groups
      }
      if (ui.collapsed === cur.ui.collapsed && ui.output_open === cur.ui.output_open
          && ui.plugs_in === cur.ui.plugs_in && ui.plugs_out === cur.ui.plugs_out
          && ui.collapsed_groups === cur.ui.collapsed_groups)
        return "noop"
      const nodes = doc.model.nodes.slice()
      nodes[i] = { ...cur, ui }
      const model = { ...doc.model, nodes }
      const text = serializeRunbook(model)
      const wb = useWorkbench.getState()
      const clean = wb.getTab(tabId)?.dirty !== true && !(tabId in wb.backups)
      if (clean) {
        // doc.text deliberately NOT advanced: the buffer still holds the
        // pre-toggle bytes, and the write's own markSaved lines doc.text
        // up with what actually lands
        patchDoc(tabId, {
          model,
          uiRev: doc.uiRev + 1,
          uiPending: doc.uiPending ?? [wb.buffers[tabId]?.content ?? doc.text],
        })
        return "quiet"
      }
      // unsaved edits exist — the toggle joins them (normal dirty path),
      // never an implicit save of someone's half-finished work
      wb.noteEdit(tabId, text)
      patchDoc(tabId, { model, text, uiRev: doc.uiRev + 1 })
      return "dirty"
    },

    clearUiPending: (tabId, rev) => {
      const doc = get().docs[tabId]
      if (doc?.uiPending && doc.uiRev === rev) patchDoc(tabId, { uiPending: undefined })
    },

    shadowText: (tabId, text) => {
      const doc = get().docs[tabId]
      if (doc?.uiPending && !doc.uiPending.includes(text))
        patchDoc(tabId, { uiPending: [...doc.uiPending, text] })
    },

    markAgentTouched: (tabId, ids) => {
      const doc = get().docs[tabId]
      if (!doc || !ids.length) return
      const agentTouched = { ...doc.agentTouched }
      const now = Date.now()
      for (const id of ids) agentTouched[id] = now
      patchDoc(tabId, { agentTouched })
      // same expiry as the rawApply path — without it the ring sticks
      // on idle docs
      setTimeout(() => {
        const d = get().docs[tabId]
        if (!d) return
        const cutoff = Date.now() - AGENT_RING_MS
        const entries = Object.entries(d.agentTouched)
        const live = entries.filter(([, t]) => t >= cutoff)
        if (live.length !== entries.length)
          patchDoc(tabId, { agentTouched: Object.fromEntries(live) })
      }, AGENT_RING_MS + 100)
    },

    setRun: (tabId, run) => {
      if (get().docs[tabId]) patchDoc(tabId, { run })
    },

    setLogsOpen: (tabId, nodeId, open) => {
      const doc = get().docs[tabId]
      if (!doc) return
      patchDoc(tabId, {
        logsOpen: { ...doc.logsOpen, [nodeId]: open },
      })
    },

    setNodeLogs: (tabId, nodeId, lines) => {
      const doc = get().docs[tabId]
      if (!doc?.run) return
      // identical tail → no-op. A new [] over [] still flips the
      // reference, which refires the open-console refresh effect in
      // flow-node and polls forever on nodes that logged nothing
      const cur = doc.run.logs[nodeId]
      if (
        cur &&
        cur.length === lines.length &&
        cur.every((l, i) => l === lines[i])
      )
        return
      patchDoc(tabId, {
        run: { ...doc.run, logs: { ...doc.run.logs, [nodeId]: lines } },
      })
    },

    setNodeOutputs: (tabId, nodeId, outputs) => {
      const doc = get().docs[tabId]
      if (!doc?.run) return
      // same shallow-equal rationale as setNodeLogs — fetched rows are
      // fresh objects each time, so compare contents not references
      const cur = doc.run.outputs?.[nodeId]
      if (cur && JSON.stringify(cur) === JSON.stringify(outputs)) return
      patchDoc(tabId, {
        run: { ...doc.run, outputs: { ...doc.run.outputs, [nodeId]: outputs } },
      })
    },

    resetCanvas: (tabId) => {
      const doc = get().docs[tabId]
      if (!doc) return
      // remember every run id this doc covered (doc run + per-node solo
      // runs) — adoptLatestRun/refreshNodeLogs skip these or the next
      // console open resurrects the reset run from the backend
      const buried = new Set(doc.resetRunIds ?? [])
      if (doc.run?.id) buried.add(doc.run.id)
      for (const id of Object.values(doc.run?.nodeRuns ?? {})) buried.add(id)
      patchDoc(tabId, {
        run: undefined,
        logsOpen: {},
        errors: [],
        selected: [],
        resetRunIds: [...buried].slice(-100),
      })
    },

    buryRunIds: (tabId, ids) => {
      const doc = get().docs[tabId]
      if (!doc || !ids.length) return
      const buried = new Set(doc.resetRunIds ?? [])
      for (const id of ids) buried.add(id)
      patchDoc(tabId, { resetRunIds: [...buried].slice(-100) })
    },

    setView: (tabId, view) => {
      // viewport churn mustn't dirty the file — view rides along on
      // serialize() at save time but is never part of an op's text
      patchDoc(tabId, { view })
    },

    setDocEnv: (tabId, env) => {
      const doc = get().docs[tabId]
      if (!doc || doc.broken) return
      const model = { ...doc.model }
      if (env && Object.keys(env).length) model.env = env
      else delete model.env
      // same pipeline rawApply uses — the new text marks the doc dirty
      // and rides the normal backup → save path
      const text = serializeRunbook(model)
      useWorkbench.getState().noteEdit(tabId, text)
      patchDoc(tabId, { model, text })
    },

    setDocMeta: (tabId, patch) => {
      const doc = get().docs[tabId]
      if (!doc || doc.broken) return
      const model = { ...doc.model, meta: { ...doc.model.meta, ...patch } }
      // same pipeline as setDocEnv — the new text marks the doc dirty
      // and rides the normal backup → save path
      const text = serializeRunbook(model)
      useWorkbench.getState().noteEdit(tabId, text)
      patchDoc(tabId, { model, text })
    },

    setDocHints: (tabId, patch) => {
      const doc = get().docs[tabId]
      if (!doc || doc.broken) return
      const model = {
        ...doc.model,
        schema_hints: { ...doc.model.schema_hints, ...patch },
      }
      const text = serializeRunbook(model)
      useWorkbench.getState().noteEdit(tabId, text)
      patchDoc(tabId, { model, text })
    },

    serialize: (tabId) => {
      const doc = get().docs[tabId]
      if (!doc || doc.broken) return null
      // save-time only: stamp modified + bake the live view. doc.text is
      // updated to this same string by markSaved, so the ingest guard
      // sees the write as ours — never an external reload
      return serializeRunbook({
        ...doc.model,
        meta: { ...doc.model.meta, modified: new Date().toISOString() },
        view: doc.view,
      })
    },

    markSaved: (tabId, text) => {
      const doc = get().docs[tabId]
      if (!doc) return
      // extract the meta/view bytes that were written and fold them
      // into the model — serialize() stamps meta.modified + bakes the
      // live view, but the model kept the old values; without this an
      // undo back to the saved state emits different bytes and dirty
      // can never clear
      let meta = doc.model.meta
      let view = doc.model.view
      try {
        const p = JSON.parse(text) as {
          meta?: { modified?: string }
          view?: RunbookView
        }
        if (p?.meta?.modified) meta = { ...meta, modified: p.meta.modified }
        if (p?.view?.pan && typeof p.view.zoom === "number") view = p.view
      } catch {
        /* not JSON — keep the model as-is */
      }
      patchDoc(tabId, { text, model: { ...doc.model, meta, view } })
    },
  }
})

/** Scoped reads — the agent asks for a slice, not the whole graph
 * (the context-bloat contract). "full" is the escape hatch. */
export interface CanvasReadQuery {
  scope?: "summary" | "node" | "edges" | "full"
  /** scope "node": node id. scope "edges": optional node filter. */
  target?: string
}

export interface CanvasReadResult {
  ok: boolean
  scope: "summary" | "node" | "edges" | "full"
  issues: Issue[]
  broken?: string
  selected?: string[]
  /** scope summary — ids/refs only, no params or ports */
  summary?: {
    id: string
    name: string
    nodeCount: number
    edgeCount: number
    nodes: { id: string; ref: string; kind: string; label?: string }[]
  }
  /** scope node — the node plus its incident edges */
  node?: RunbookNode | null
  edges?: RunbookEdge[]
  /** scope full */
  model?: Runbook
}

function scopedRead(model: Runbook, q?: CanvasReadQuery): CanvasReadResult {
  const scope = q?.scope ?? "full"
  const issues = validateGraph(model)
  const touches = (e: RunbookEdge, id: string) => {
    const f = splitRef(e.from)
    const t = splitRef(e.to)
    return f?.node === id || t?.node === id
  }
  switch (scope) {
    case "summary":
      return {
        ok: true,
        scope,
        issues,
        summary: {
          id: model.id,
          name: model.name,
          nodeCount: model.nodes.length,
          edgeCount: model.edges.length,
          nodes: model.nodes.map((n) => ({
            id: n.id,
            ref: n.ref,
            kind: n.kind,
            label: n.label,
          })),
        },
      }
    case "node": {
      const n = q?.target ? (model.nodes.find((x) => x.id === q.target) ?? null) : null
      return {
        ok: true,
        scope,
        issues: n ? issues.filter((i) => i.node === n.id) : issues,
        node: n,
        edges: n ? model.edges.filter((e) => touches(e, n.id)) : [],
      }
    }
    case "edges":
      return {
        ok: true,
        scope,
        issues,
        edges: q?.target ? model.edges.filter((e) => touches(e, q.target!)) : model.edges,
      }
    default:
      return { ok: true, scope: "full", issues, model }
  }
}

/** Agent surface — `canvas_apply`. Same ops, same validation; the report
 * carries structured errors the agent can correct. */
export function canvasApply(tabId: string, ops: GraphOp[]): CanvasApplyReport {
  return useCanvas.getState().apply(tabId, ops, { origin: "agent" })
}

/** Agent read of an open doc — scoped by default-friendly query. */
export function canvasRead(tabId: string, query?: CanvasReadQuery): CanvasReadResult {
  const doc = useCanvas.getState().docs[tabId]
  if (!doc) return { ok: false, scope: query?.scope ?? "full", issues: [] }
  if (doc.broken)
    return { ok: false, scope: query?.scope ?? "full", issues: [], broken: doc.broken }
  return { ...scopedRead(doc.model, query), selected: doc.selected }
}

/** Agent read of a `.runbook` by path — works whether or not the file is
 * open in a tab. Open docs win (their buffer is the freshest state). */
export async function canvasReadFile(
  ws: string,
  path: string,
  query?: CanvasReadQuery
): Promise<CanvasReadResult> {
  const open = useCanvas.getState().docs[fileTabId(ws, path)]
  if (open) {
    // an open doc IS the freshest state — broken included; reading the
    // disk copy would silently report a file the user isn't looking at
    if (open.broken)
      return { ok: false, scope: query?.scope ?? "full", issues: [], broken: open.broken }
    return { ...scopedRead(open.model, query), selected: open.selected }
  }
  try {
    const read = await api.readFile(ws, path)
    const model = parseRunbook(read.content)
    return scopedRead(model, query)
  } catch (e) {
    return {
      ok: false,
      scope: query?.scope ?? "full",
      issues: [],
      broken: e instanceof Error ? e.message : String(e),
    }
  }
}

/** Agent write of a `.runbook` by path — ATOMIC_SYNC's closed-file path:
 * read → parse → applyOps → etag-protected write. An open tab routes
 * through the doc/buffer path instead (dirty state, undo, ✦ rings). */
export async function canvasApplyFile(
  ws: string,
  path: string,
  ops: GraphOp[]
): Promise<CanvasApplyReport> {
  const tabId = fileTabId(ws, path)
  const open = useCanvas.getState().docs[tabId]
  if (open) {
    // broken doc: apply() silently returns an empty report — surface
    // it as fatal so the agent knows nothing happened
    if (open.broken)
      return {
        applied: [],
        rejected: [],
        touched: [],
        fatal: { code: "broken", message: open.broken },
      }
    return useCanvas.getState().apply(tabId, ops, { origin: "agent" })
  }
  let model: Runbook
  let etag: string | undefined
  try {
    const read = await api.readFile(ws, path)
    etag = read.etag
    model = parseRunbook(read.content)
  } catch (e) {
    return {
      applied: [],
      rejected: [],
      touched: [],
      fatal: {
        code: "io_error",
        message: e instanceof Error ? e.message : String(e),
      },
    }
  }
  const res = applyOps(model, ops)
  const rejected = res.results
    .filter((r): r is OpResult & { error: OpError } => !r.ok)
    .map((r) => ({ op: r.op, error: r.error }))
  if (res.model !== model) {
    try {
      // the write IS a save — stamp modified like the doc path does
      await api.writeFile(
        ws,
        path,
        serializeRunbook({
          ...res.model,
          meta: { ...res.model.meta, modified: new Date().toISOString() },
        }),
        etag
      )
    } catch (e) {
      return {
        applied: res.results.filter((r) => r.ok),
        rejected,
        touched: [],
        fatal: {
          code: "write_conflict",
          message: e instanceof Error ? e.message : String(e),
        },
      }
    }
  }
  return { applied: res.results.filter((r) => r.ok), rejected, touched: res.touched }
}

// Doc lifecycle follows the buffer: closeFile drops the buffer → doc goes
// with it. Docs outlive unmount (inactive tabs keep their model+undo).
useWorkbench.subscribe((s, prev) => {
  if (s.buffers === prev.buffers) return
  const docs = useCanvas.getState().docs
  for (const id of Object.keys(docs)) if (!(id in s.buffers)) useCanvas.getState().dispose(id)
})
