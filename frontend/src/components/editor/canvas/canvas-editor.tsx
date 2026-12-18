/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Canvas editor — the xyflow adapter over the graph model. The model is
 * truth for what persists (nodes, edges, params); the flow layer owns
 * gesture-state (drag positions, selection, measured sizes) via local
 * node state — the documented fast path. Ops commit on gesture end:
 * dragStop → move_node, connect → add_edge, delete → remove_*.
 *
 * The document text is shared with the workbench: ingest watches the live
 * text (backup ?? baseline), so external reloads and hot-exit restores
 * rebuild the canvas automatically. */

import { useCallback, type CSSProperties, useEffect, useRef, useState } from "react"
import {
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type NodePositionChange,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { Compass, AlertTriangle } from "lucide-react"

import {
  useCanvas,
  NODE_DRAG_MIME,
  FILE_DRAG_MIME,
  ENV_DRAG_MIME,
  AGENT_RING_MS,
} from "./store"
import { useWorkbench } from "@/lib/workbench"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useExplorer } from "@/stores/explorer"
import { api } from "@/lib/api"
import { cn } from "@/lib/utils"
import { useResolvedMode } from "@/lib/appearance"
import { saveTab } from "@/lib/editor-bridge"
import { joinRef, splitRef, rid, type RunbookNode } from "./model/types"
import { checkEdge, topoOrder } from "./model/validate"
import { dtypeInfo } from "./model/dtypes"
import { useRuneCollapse } from "@/lib/appearance"
import { instantiate, nodeDef, defaultWidth } from "./model/registry"
import { SorceryNode, type FlowNode } from "./flow-node"
import { GhostNode } from "./ghost-node"
import { GhostWireEdge } from "./ghost-wire-edge"
import { toast } from "sonner"
import { enumerateSelectionPairs, enumerateWirePairs, selectGhostWires } from "./ghost-wires"
import { fanPositions, type FanRect } from "./ghost-fan"
import { QuickAddMenu } from "./quick-add"
import { useQuickAdd } from "./use-quick-add"
import { CanvasChrome } from "./chrome"
import type { PaneTab } from "@/stores/panes"
import type { GraphOp } from "./model/ops"
import type { CanvasDoc } from "./store"

const nodeTypes = { sorcery: SorceryNode, sorceryGhost: GhostNode }
const edgeTypes = { ghostWire: GhostWireEdge }

/** Card width before the user resizes — matches the resizer's floor
 * (180) plus headroom so a port row + dtype badge fit unwrapped. */
const NODE_W = 220
/** Wider floor for nodes that aren't data sources — scripts, viewers,
 * io, blueprints, agent routers and custom packs render functional rows
 * (params, consoles, viewer surfaces) that need more room than a data
 * node's label + port. Height is untouched: it stays content-driven. */
const NODE_W_WIDE = 300

function toFlowNodes(doc: CanvasDoc, tabId: string, prev: FlowNode[]): FlowNode[] {
  const byId = new Map(prev.map((n) => [n.id, n]))
  const now = Date.now()
  // execution-order badges — one topo pass per model change; null on a
  // cyclic graph (nothing would run anyway) so badges hide
  const order = topoOrder(doc.model)
  return doc.model.nodes.map((n) => {
    const ex = byId.get(n.id)
    const selected = doc.selected.includes(n.id)
    const agent = now - (doc.agentTouched[n.id] ?? 0) < AGENT_RING_MS
    const collapsed = !!n.ui.collapsed
    const runState = doc.run?.nodes[n.id]
    // nodeTimes rebuilds every poll tick — reuse the previous object when
    // the fields are unchanged or memo(SorceryNode) re-renders every node
    // on every poll
    const nt = doc.run?.nodeTimes?.[n.id]
    const runTime =
      nt && ex?.data.runTime &&
      ex.data.runTime.started_at === nt.started_at &&
      ex.data.runTime.ended_at === nt.ended_at
        ? ex.data.runTime
        : nt
    const logsOpen = !!doc.logsOpen[n.id]
    const logs = doc.run?.logs[n.id]
    const outputs = doc.run?.outputs?.[n.id]
    const nodeError = doc.run?.nodeErrors?.[n.id]
    const orderNum = order?.get(n.id)
    // clone-on-write in applyOps keeps untouched model nodes identical —
    // reuse the whole flow object so memo(SorceryNode) skips the subtree;
    // only genuinely changed nodes produce new objects
    // height must be DEFINITE — the card is height:100%; against a
    // min-height-only wrapper the percentage resolves to auto and the
    // card stays at content height while the wrapper grows (minimap
    // showed it, canvas looked clipped). "Never clip" is preserved by
    // the node's corrective resize_node op when content exceeds ui.h.
    // A collapsed node drops the height entirely: the wrapper falls back
    // to auto and shrinks to header+summary, and the model keeps its
    // stored ui.h for when it expands again. Same whenever the node has
    // no height-owning region mounted — ui.h belongs to the console/
    // viewer, so a closed Output (or a sys:data node, which never has
    // one) shrinks to content instead of holding a dead-space box.
    const sysData = n.ref.startsWith("sys:data:")
    const bare = collapsed || sysData || !logsOpen
    /* definite width always (bio's CustomNode: nodeData.width || 280) —
     * an unset ui.w left the wrapper shrink-to-fit, where a pack node's
     * description row contributes its FULL unwrapped text width (clamp
     * only caps lines; max-content still demands one line), so custom
     * nodes ballooned wide and every drop landed at a different size.
     * A fixed default also means a node's width can't jitter when its
     * content changes — resize writes a real ui.w over this. */
    const dataSrc =
      n.ref.startsWith("sys:data:") || n.ref.startsWith("sys:file:")
    const w = n.ui.w ?? defaultWidth(n.ref, dataSrc ? NODE_W : NODE_W_WIDE)
    const style = bare
      ? { width: w }
      : { width: w, ...(n.ui.h ? { height: n.ui.h } : {}) }
    if (
      ex &&
      ex.data.node === n &&
      ex.data.agent === agent &&
      ex.data.tabId === tabId &&
      ex.data.collapsed === collapsed &&
      ex.data.runState === runState &&
      ex.data.runTime === runTime &&
      ex.data.logsOpen === logsOpen &&
      ex.data.logs === logs &&
      ex.data.outputs === outputs &&
      ex.data.nodeError === nodeError &&
      ex.data.orderNum === orderNum &&
      (ex.selected ?? false) === selected &&
      (ex.dragging || (ex.position.x === n.ui.x && ex.position.y === n.ui.y)) &&
      ((ex.style?.width === style?.width &&
        ex.style?.height === style?.height) ||
        (!ex.style && !style))
    )
      return ex
    return {
      id: n.id,
      type: "sorcery" as const,
      // a node mid-drag owns its position; resync would snap it back
      position: ex?.dragging ? ex.position : { x: n.ui.x, y: n.ui.y },
      // carry RF's measurement across rebuilds — a fresh object without
      // `measured` reads as uninitialized, so RF re-measures and emits a
      // dimensions change on every resync; a real size change (collapse)
      // still registers via its ResizeObserver
      ...(ex?.measured ? { measured: ex.measured } : {}),
      style,
      data: { node: n, tabId, agent, collapsed, runState, runTime, logsOpen, logs, outputs, nodeError, orderNum },
      selected,
    }
  })
}

function toFlowEdges(doc: CanvasDoc, prev: Edge[]): Edge[] {
  const nodeIds = new Set(doc.model.nodes.map((n) => n.id))
  const byId = new Map(prev.map((e) => [e.id, e]))
  return doc.model.edges
    .filter((e) => {
      // defensive: never hand xyflow an edge with a missing endpoint —
      // the renderer hard-fails on dangling refs
      const f = splitRef(e.from)
      const t = splitRef(e.to)
      return !!f && !!t && nodeIds.has(f.node) && nodeIds.has(t.node)
    })
    .map((e) => {
    const f = splitRef(e.from)
    const t = splitRef(e.to)
    const src = f && doc.model.nodes.find((n) => n.id === f.node)
    const dtype = f && src?.out.find((p) => p.id === f.port)?.dtype
    const color = dtypeInfo(dtype ?? "any").color
    const selected = doc.selected.includes(e.id)
    const ex = byId.get(e.id)
    if (
      ex &&
      ex.source === f?.node &&
      ex.sourceHandle === f?.port &&
      ex.target === t?.node &&
      ex.targetHandle === t?.port &&
      (ex.selected ?? false) === selected &&
      (ex.style as { stroke?: string } | undefined)?.stroke === color
    )
      return ex
    return {
      id: e.id,
      source: f?.node ?? "",
      sourceHandle: f?.port,
      target: t?.node ?? "",
      targetHandle: t?.port,
      selected,
      style: { stroke: color, strokeWidth: 1.5, strokeDasharray: "6 4" },
    }
  })
}

function CanvasInner({ tab }: { tab: PaneTab }) {
  const doc = useCanvas((s) => s.docs[tab.id])
  // live document text: unsaved backup over the disk baseline — the same
  // contract the code editor's model follows
  const liveText = useWorkbench(
    (s) => s.backups[tab.id] ?? s.buffers[tab.id]?.content
  )
  const [nodes, setNodes] = useState<FlowNode[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const mode = useResolvedMode()
  const rf = useReactFlow()

  const apply = (ops: GraphOp[]) => useCanvas.getState().apply(tab.id, ops)

  /* quick-add bubble — a connection dropped on empty canvas (not on a
   * handle) opens the node picker at the drop point; the pick lands as
   * add_node + add_edge in ONE op batch so undo undoes both halves.
   * model/quick-add.ts owns the logic, use-quick-add.ts the state. */
  const qa = useQuickAdd(
    doc?.model,
    apply,
    api.customNodes,
    /* `@` in the picker searches the same workspace the file explorer
     * treats as active — the explorer's selection, else the first live
     * workspace, else the tab's own ws. Resolved at call time so it
     * tracks whatever the explorer is focused on. */
    (q: string) => {
      const ex = useExplorer.getState()
      const ws =
        (ex.selected?.ws &&
        !ex.workspaces.find((w) => w.id === ex.selected?.ws)?.missing
          ? ex.selected.ws
          : ex.workspaces.find((w) => !w.missing)?.id) ?? tab.ws
      if (!ws) return Promise.resolve([])
      return api.searchFiles(ws, q, 50)
    }
  )

  /* RUNE ghost suggestions — ephemeral overlay state, deliberately NOT
   * in the canvas store or runbook model: ghosts never serialize, never
   * dirty the file, and die with the tab. `seq` invalidates in-flight
   * fetches when a newer drop supersedes them. */
  interface GhostSug {
    key: string
    type: string
    srcId?: string
    label: string
    confidence: number
    rank: number
    connect?: { source_port: string; target_port: string }
    x: number
    y: number
    /* fan-layout height estimate — the collision set for later
     * generations reads it; absent on pre-fix ghosts, falls back flat */
    h?: number
    unavailable: boolean
    /* "in" marks a predecessor ghost — it feeds the source node rather
     * than continuing it: the fan mirrors left, the wire runs
     * ghost→node, accept inverts, and chaining does not apply */
    dir?: "in"
    terminal?: boolean
  }
  interface GhostState {
    sourceId: string
    sugs: GhostSug[]
  }
  type RuneSourceNode = Pick<RunbookNode, "id" | "ref" | "ui"> & Partial<RunbookNode>
  const [ghosts, setGhosts] = useState<GhostState | null>(null)
  /* ghost wires — edge suggestions between nodes that BOTH already
   * exist (the graph-completion half of the copilot). Same ephemeral
   * overlay discipline as node ghosts: never serialized, never in the
   * undo stack, die with the tab. `wireSeq` invalidates in-flight
   * fetches when a newer drop supersedes them. */
  interface GhostWire {
    key: string
    srcId: string
    srcPort: string
    dstId: string
    dstPort: string
    confidence: number
    srcType: string
    dstType: string
  }
  const [ghostWires, setGhostWires] = useState<GhostWire[]>([])
  const wireSeq = useRef(0)
  const selWireTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const graphWireTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /* pairs the user has already refused this session — rejection or a
   * pane-click dismissal. continuous evaluation must never resurrect a
   * wire the user already pushed away: copilot, not nag */
  const suppressedWires = useRef(new Set<string>())
  /* the resync effect sits before the early return, where the scheduler
   * const below does not exist yet — on the doc-less first render its
   * closure would hit TDZ. latest-ref indirection is the legal bridge */
  const graphWireFn = useRef<(() => void) | null>(null)
  const runeCollapseAt = useRuneCollapse()
  /* clicking a collapsed ghost expands it in place — inspect the full
   * card before deciding; click again to re-collapse */
  const [ghostOpen, setGhostOpen] = useState<Set<string>>(new Set())
  /* hovered ghost key — drives branch-path highlighting: the chain
   * from the real source through every ancestor down to it */
  const [hoverGhost, setHoverGhost] = useState<string | null>(null)
  const ghostSeq = useRef(0)
  const ghostOverlayLogged = useRef(-1)
  const ghostsRef = useRef<GhostState | null>(null)
  useEffect(() => {
    ghostsRef.current = ghosts
  }, [ghosts])

  // text → doc. Identity check inside ingest keeps our own serializes
  // from reparsing; external changes (clean reload, revert, restored
  // backup) land as new text and rebuild.
  useEffect(() => {
    if (liveText !== undefined) useCanvas.getState().ingest(tab.id, liveText)
  }, [liveText, tab.id])

  // model → flow sync. Runs on ops/undo/external edits — NOT during a
  // drag (the model doesn't change mid-gesture), so positions stay live.
  // Ghosts ride INSIDE the nodes state — controlled-mode xyflow only
  // fully owns nodes that live here: measurement round-trips, pointer
  // interaction and edge anchoring all depend on it. They never touch
  // the model — ops target model ids only — and the sync rebuilds them
  // fresh on every pass, so they cost nothing when absent.
  useEffect(() => {
    const live =
      doc && ghosts && doc.model.nodes.some((n) => n.id === ghosts.sourceId)
        ? ghosts
        : null
    const liveSugs = live?.sugs ?? []
    setNodes((prev) => [
      ...(doc ? toFlowNodes(doc, tab.id, prev) : []),
      ...(liveSugs.map((sg) => ({
        id: `ghost-${sg.key}`,
        type: "sorceryGhost" as const,
        /* a resync mid-drag must not snap the card back to its fan
         * position — the same dragging carve-out real nodes get. the
         * drop lands in ghost state on drag end (onNodesChange), which
         * is what makes the position survive every later resync */
        position: (() => {
          const ex = prev.find((n) => n.id === `ghost-${sg.key}`)
          return ex?.dragging ? ex.position : { x: sg.x, y: sg.y }
        })(),
        width: 300,
        height: 280,
        connectable: false,
        data: {
          flowData: (() => {
            const def = nodeDef(sg.type)
            if (!def) return undefined
            return {
              node: {
                ...instantiate(def, { x: sg.x, y: sg.y }),
                id: `ghost-${sg.key}`,
              },
              tabId: tab.id,
              collapsed:
                runeCollapseAt > 0 &&
                liveSugs.length >= runeCollapseAt &&
                !ghostOpen.has(`ghost-${sg.key}`),
            }
          })(),
          label: sg.label,
          desc: nodeDef(sg.type)?.description,
          type: sg.type,
          confidence: sg.confidence,
          unavailable: sg.unavailable,
          dir: sg.dir,
          onAccept: () => acceptGhost(sg),
          onReject: () => rejectGhost(sg.key),
          terminal: sg.terminal,
          inPath: (() => {
            if (!hoverGhost) return false
            const chain = new Set([hoverGhost])
            let cur = liveSugs.find((x) => x.key === hoverGhost)
            while (cur?.srcId?.startsWith("ghost-")) {
              const pk = cur.srcId.slice(6)
              if (chain.has(pk)) break
              chain.add(pk)
              cur = liveSugs.find((x) => x.key === pk)
            }
            return chain.has(sg.key)
          })(),
          onHover: (k: string | null) => setHoverGhost(k ? sg.key : null),
          onContinue: () => continueGhost(sg),
        },
      })) as unknown as FlowNode[]),
    ])
  }, [doc?.model, doc?.selected, doc?.agentTouched, doc?.logsOpen, doc?.run, tab.id, ghosts, runeCollapseAt, ghostOpen, hoverGhost])

  useEffect(() => {
    setEdges((prev) => (doc ? toFlowEdges(doc, prev) : []))
    graphWireFn.current?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.model, doc?.selected])

  const model = doc?.model

  // while an edge endpoint is being dragged, the edge still occupies its
  // old port in the model — ignore it so previews/validation see reality.
  // ALL hooks live above the early returns — a conditional hook crashes
  // the mount (doc arrives via effect: first render has none)
  const rewiringEdge = useRef<string | null>(null)
  /* last cursor position over the canvas — Shift+A opens the quick-add
   * bubble AT the cursor (Blender-style); falls back to pane center
   * when the pointer has never been inside */
  const mousePos = useRef<{ x: number; y: number } | null>(null)
  /* ghosts are a transient hint — 3s on screen, then they dissolve.
   * A fresh click restarts the clock; accept/reject end it early. */
  const ghostTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  /* organize moves the REAL lattice — the ghost fan must follow or it
   * strands where its source used to be (and usually ends up under the
   * freshly packed nodes). re-places generation by generation through
   * the shared fan rule: real-node-anchored sugs first, then chained
   * generations off their freshly-placed parents. heights ride on the
   * sugs, so the collapsed/open pitch decided at fetch time survives
   * the move. hand-dragged ghost positions are reset — organize is a
   * deliberate tidy action, and it does the same to real nodes */
  const repositionGhosts = useCallback(() => {
    const gs = ghostsRef.current
    if (!gs?.sugs.length) return
    const cur = useCanvas.getState().docs[tab.id]
    if (!cur) return
    const real = new Map<string, FanRect>()
    for (const n of cur.model.nodes)
      real.set(n.id, { x: n.ui.x, y: n.ui.y, w: n.ui.w ?? 300, h: n.ui.h ?? 220 })
    const ghostBox = new Map<string, FanRect>()
    const out = new Map<string, { x: number; y: number }>()
    let remaining = [...gs.sugs]
    for (;;) {
      const ready = remaining.filter(
        (sg) => sg.srcId && (real.has(sg.srcId) || ghostBox.has(sg.srcId))
      )
      if (!ready.length) break
      /* siblings of one parent fan together — grouping keeps them in
       * one column instead of scattering one per obstacle check */
      /* grouping keys on source AND direction — a node's upstream and
       * downstream fans anchor to the same node but open opposite sides */
      const groups = new Map<string, typeof ready>()
      for (const sg of ready) {
        const gk = `${sg.srcId!}:${sg.dir ?? "out"}`
        const arr = groups.get(gk) ?? []
        arr.push(sg)
        groups.set(gk, arr)
      }
      for (const [gk, sibs] of groups) {
        const srcId = gk.split(":")[0]
        const gdir = gk.endsWith(":in") ? "in" as const : "out" as const
        const anchorRect = real.get(srcId) ?? ghostBox.get(srcId)!
        const obstacles = [...real.values(), ...ghostBox.values()]
        const spots = fanPositions(
          anchorRect,
          sibs.map((s) => s.h ?? 280),
          obstacles,
          24,
          gdir,
        )
        sibs.forEach((sg, i) => {
          out.set(sg.key, spots[i])
          ghostBox.set(`ghost-${sg.key}`, {
            x: spots[i].x,
            y: spots[i].y,
            w: 300,
            h: sg.h ?? 280,
          })
        })
      }
      const done = new Set(ready.map((sg) => sg.key))
      remaining = remaining.filter((sg) => !done.has(sg.key))
    }
    if (!out.size) return
    setGhosts((prev) =>
      prev
        ? {
            ...prev,
            sugs: prev.sugs.map((sg) =>
              out.has(sg.key) ? { ...sg, x: out.get(sg.key)!.x, y: out.get(sg.key)!.y } : sg
            ),
          }
        : prev
    )
  }, [tab.id])

  if (!doc)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Loading canvas…
      </div>
    )

  if (doc.broken)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground border-2 border-destructive/60">
        <AlertTriangle className="h-5 w-5 text-destructive" />
        <span>This .runbook can't be read — {doc.broken}</span>
        <span className="text-muted-foreground/60">
          Fix the JSON in the code editor, or revert the file.
        </span>
      </div>
    )

  /* RUNE suggestions — fetch is fire-and-forget: any failure (503,
   * unreachable, unconfigured) reads as no copilot, never an error.
   * The source type is the node's RUNE identity — `origin` carries
   * custom:<id> for pack-installed nodes, builtins use their ref. */
  const fetchGhosts = (
    node: RuneSourceNode,
    opts?: { append?: boolean }
  ) => {
    const runeCfg = (doc.model.schema_hints?.rune ?? {}) as {
      enabled?: boolean
      top_k?: number
    }
    if (runeCfg.enabled === false) return
    const sourceType = node.origin ?? node.ref
    const seq = ++ghostSeq.current
    console.log("[rune] suggest →", sourceType)
    /* the upstream mirror fires with the same trigger — selecting or
     * dropping a node asks BOTH questions: what follows it, and what
     * should feed it. chain continuations (append) stay forward-only */
    if (!opts?.append) fetchPrevGhosts(node)
    api
      .runeSuggest({ source_type: sourceType, top_k: runeCfg.top_k ?? 3 })
      .then((res) => {
        if (seq !== ghostSeq.current) return
        const wiredTypes = new Set(
          doc.model.edges
            .filter((e) => e.from === node.id || e.from.startsWith(`${node.id}.`))
            .map((e) => {
              const tid = e.to.split(".")[0]
              const tgt = doc.model.nodes.find((n) => n.id === tid)
              return tgt ? (tgt.origin ?? tgt.ref) : null
            })
            .filter(Boolean)
        )
        const srcDef = nodeDef(node.origin ?? node.ref)
        const srcOuts = [
          ...(node.out ?? []),
          ...(srcDef?.out ?? []).filter(
            (d) => !(node.out ?? []).some((p) => p.id === d.id)
          ),
        ]
        /* never suggest what the graph already has: accepting would
         * materialize a SECOND copy of a node the user already owns —
         * noise at best, a wrong duplicate at worst. wiredTypes covers
         * the source's downstream; this covers the whole canvas. the fan
         * set does the same across ghost generations, so a chain can't
         * offer a type it is already previewing two levels up */
        const existingTypes = new Set(
          doc.model.nodes.map((n) => n.origin ?? n.ref)
        )
        const fanTypes = new Set((ghosts?.sugs ?? []).map((sg) => sg.type))
        const rawCount = (res.suggestions ?? []).length
        const list = (res.suggestions ?? []).filter((sug) => {
          const def = nodeDef(sug.type)
          if (!def || wiredTypes.has(sug.type) || !sug.connect) return false
          if (existingTypes.has(sug.type) || fanTypes.has(sug.type)) return false
          return (
            srcOuts.some((p) => p.id === sug.connect!.source_port) &&
            (def.in ?? []).some((p) => p.id === sug.connect!.target_port)
          )
        })
        console.log(
          `[rune] ${sourceType} → ${list.length} suggestion(s)`,
          list.map((s) => `${s.type} (${Math.round((s.confidence ?? 0) * 100)}%)`)
        )
        if (!list.length) {
          // replace mode: nothing to show at all. append mode: the
          // parent branch dead-ends — mark it terminal so its continue
          // arrow stops inviting clicks that lead nowhere.
          if (!opts?.append) {
            setGhosts((prev) => {
              const kin = (prev?.sugs ?? []).filter(
                (sg) => sg.dir === "in" && sg.srcId === node.id
              )
              return kin.length ? { sourceId: node.id, sugs: kin } : null
            })
            return
          }
          if (rawCount === 0) {
            /* the arrow promised "what comes next" and the answer is
             * nothing — say so. silent disappearance reads as broken;
             * and the boundary of the suggestions IS the boundary of
             * RUNE's corpus, which is honest information worth stating.
             * the id dedupes a double-click before the response lands */
            const label = nodeDef(node.origin ?? node.ref)?.title ?? node.origin ?? node.ref
            /* a dead-end is not an error — it is the edge of RUNE's map.
             * and because manual wires report transitions back to the
             * model, the message can be honest AND actionable: wire it
             * yourself and the frontier moves */
            toast(`Uncharted territory`, {
              id: `rune-deadend-${node.id}`,
              description: `RUNE hasn't learned what follows ${label} yet — wire the next step yourself and it will remember`,
              icon: <Compass className="h-4 w-4 text-primary" />,
            })
          }
          // terminal either way — raw-empty says so with the toast,
          // all-filtered quietly; both stop inviting dead clicks
          setGhosts((prev) =>
            prev
              ? {
                  ...prev,
                  sugs: prev.sugs.map((sg) =>
                    `ghost-${sg.key}` === node.id ? { ...sg, terminal: true } : sg
                  ),
                }
              : prev
          )
          return
        }
        const width = node.ui.w ?? 300
        /* collision set: real nodes AND the fan's own ghosts. a chained
         * generation sprouts right of its parent — straight into the
         * column the parent's siblings already occupy — and before this
         * the escape walk was blind to all of them. append mode avoids
         * the standing fan; replace mode discards it, so it can reuse
         * the space. siblings just placed join the set as the fan
         * builds, so the escape walk can't stack two fresh cards in
         * the same hole either */
        const rects = doc.model.nodes
          .filter((n) => n.id !== node.id)
          .map((n) => ({
            x: n.ui.x,
            y: n.ui.y,
            w: n.ui.w ?? 300,
            h: n.ui.h ?? 220,
          }))
        if (opts?.append)
          for (const sg of ghosts?.sugs ?? [])
            rects.push({ x: sg.x, y: sg.y, w: 300, h: sg.h ?? 280 })
        list.forEach((sug, i) =>
          void api
            .runeFeedback({
              kind: "impression",
              source_type: sourceType,
              candidate_type: sug.type,
              rank_shown: i + 1,
            })
            .catch(() => {})
        )
        /* card height is content-driven, so flat spacing overlaps:
         * an open card with a long description and five ports is 450px+
         * where a tight one is 280 — a fixed 360 pitch stacked the tall
         * ones straight onto their neighbors. same rule layout.ts
         * writes down: the estimate must not UNDERestimate, whitespace
         * is fine, overlap is not. collapsed fans are near-uniform
         * (ports fold away, only the description length varies); open
         * cards add the port rails back */
        const collapsedFan = runeCollapseAt > 0 && list.length >= runeCollapseAt
        const estH = (sug: (typeof list)[number]) => {
          const d = nodeDef(sug.type)
          const lines = Math.min(Math.ceil((d?.description ?? "").length / 45) || 1, 6)
          if (collapsedFan) return 110 + lines * 20 + 30
          const ports = Math.max(d?.in?.length ?? 0, d?.out?.length ?? 0)
          return 150 + lines * 20 + 26 + ports * 26
        }
        const heights = list.map(estH)
        /* placement is the shared fan rule (ghost-fan.ts) — spawn and
         * post-organize repositioning must draw the same shape */
        const spots = fanPositions(
          { x: node.ui.x, y: node.ui.y, w: width, h: node.ui.h ?? 220 },
          heights,
          rects,
        )
        const build = (sug: (typeof list)[number], i: number) => ({
              key: `${node.id}-${i}-${sug.type}`,
              srcId: node.id,
              type: sug.type,
              label: sug.label || sug.type,
              confidence: sug.confidence ?? 0,
              rank: i + 1,
              connect: sug.connect,
              x: spots[i].x,
              y: spots[i].y,
              h: heights[i],
              unavailable: false,
            })
        const placements = list.map((sug, i) => build(sug, i))
        setGhosts((prev) => {
          const fresh = {
            sourceId: node.id,
            sugs: placements,
          }
          if (!opts?.append || !prev) {
            /* replace mode drops the forward generations but keeps this
             * node's predecessor ghosts — the two fans answer different
             * questions about the same click, and the prev response may
             * not have landed yet */
            const kin = (prev?.sugs ?? []).filter(
              (sg) => sg.dir === "in" && sg.srcId === node.id
            )
            return { ...fresh, sugs: [...kin, ...placements] }
          }
          const keys = new Set(prev.sugs.map((sg) => sg.key))
          return {
            sourceId: prev.sourceId,
            sugs: [...prev.sugs, ...fresh.sugs.filter((sg) => !keys.has(sg.key))],
          }
        })
      })
      .catch((err) => {
        // 503 = no copilot configured/reachable — still silent in the UI
        // but visible here, because "nothing happened" is undebuggable
        // without it
        console.log("[rune] suggest failed — no copilot", err)
      })
  }


  /* predecessor suggestions — the upstream half of the copilot. a node
   * rarely starts a pipeline: clicking or dropping it should offer what
   * FEEDS it, not only what follows it. the scan is RUNE's reverse pair
   * ranking; the fan mirrors left; wires run ghost→node. predecessors
   * are terminal — chaining is a forward exploration concept — and the
   * target input must be able to take the wire (unwired or multi),
   * because an accept that validation would reject is noise */
  const fetchPrevGhosts = (
    node: RuneSourceNode,
    opts?: { append?: boolean }
  ) => {
    const runeCfg = (doc.model.schema_hints?.rune ?? {}) as {
      enabled?: boolean
      top_k?: number
    }
    if (runeCfg.enabled === false) return
    const targetType = node.origin ?? node.ref
    const seq = ghostSeq.current
    api
      .runePrev({ target_type: targetType, top_k: runeCfg.top_k ?? 3 })
      .then((res) => {
        if (seq !== ghostSeq.current) return
        const dropPrev = () =>
          setGhosts((prev) => {
            const rest = (prev?.sugs ?? []).filter((sg) => sg.dir !== "in")
            return rest.length && prev ? { ...prev, sugs: rest } : null
          })
        /* types already feeding this node — re-offering them is the
         * upstream twin of suggesting a type already wired downstream */
        const feedingTypes = new Set(
          doc.model.edges
            .filter((e) => e.to === node.id || e.to.startsWith(`${node.id}.`))
            .map((e) => {
              const fid = e.from.split(".")[0]
              const src = doc.model.nodes.find((n) => n.id === fid)
              return src ? (src.origin ?? src.ref) : null
            })
            .filter(Boolean)
        )
        const existingTypes = new Set(doc.model.nodes.map((n) => n.origin ?? n.ref))
        const fanTypes = new Set((ghosts?.sugs ?? []).map((sg) => sg.type))
        /* inputs already occupied — a single-wire socket can't take a
         * second edge, so a predecessor that would land there is noise */
        const wiredInputs = new Set(
          doc.model.edges
            .filter((e) => e.to.split(".")[0] === node.id)
            .map((e) => e.to.split(".")[1])
        )
        const nodeIns = [
          ...(node.in ?? []),
          ...(nodeDef(node.origin ?? node.ref)?.in ?? []).filter(
            (d) => !(node.in ?? []).some((pp) => pp.id === d.id)
          ),
        ]
        const list = (res.suggestions ?? []).filter((sug) => {
          const def = nodeDef(sug.type)
          if (!def || !sug.connect) return false
          if (feedingTypes.has(sug.type) || existingTypes.has(sug.type) || fanTypes.has(sug.type))
            return false
          const outOk = (def.out ?? []).some((pp) => pp.id === sug.connect!.source_port)
          const inPort = nodeIns.find((pp) => pp.id === sug.connect!.target_port)
          if (!outOk || !inPort) return false
          if (wiredInputs.has(inPort.id) && !inPort.multi) return false
          return true
        })
        console.log(
          `[rune] ${targetType} ← ${list.length} predecessor(s)`,
          list.map((s) => `${s.type} (${Math.round((s.confidence ?? 0) * 100)}%)`)
        )
        if (!list.length) {
          if (!opts?.append) {
            dropPrev()
            return
          }
          /* chained upstream dead-end — same contract as the forward
           * arrow: an explicit click deserves an explicit answer, and
           * the answer is honest — the model just has not seen what
           * feeds this type yet */
          if ((res.suggestions ?? []).length === 0) {
            const label = nodeDef(node.origin ?? node.ref)?.title ?? node.origin ?? node.ref
            toast(`Uncharted territory`, {
              id: `rune-deadend-${node.id}`,
              description: `RUNE hasn't learned what feeds ${label} yet — wire the step yourself and it will remember`,
              icon: <Compass className="h-4 w-4 text-primary" />,
            })
          }
          setGhosts((prev) =>
            prev
              ? {
                  ...prev,
                  sugs: prev.sugs.map((sg) =>
                    `ghost-${sg.key}` === node.id ? { ...sg, terminal: true } : sg
                  ),
                }
              : prev
          )
          return
        }
        list.forEach((sug, i) =>
          void api
            .runeFeedback({
              kind: "impression",
              source_type: sug.type,
              candidate_type: targetType,
              task: "prev",
              rank_shown: i + 1,
            })
            .catch(() => {})
        )
        const rects = doc.model.nodes
          .filter((n) => n.id !== node.id)
          .map((n) => ({
            x: n.ui.x,
            y: n.ui.y,
            w: n.ui.w ?? 300,
            h: n.ui.h ?? 220,
          }))
        for (const sg of ghosts?.sugs ?? [])
          rects.push({ x: sg.x, y: sg.y, w: 300, h: sg.h ?? 280 })
        const collapsedFan = runeCollapseAt > 0 && list.length >= runeCollapseAt
        const estH = (sug: (typeof list)[number]) => {
          const d = nodeDef(sug.type)
          const lines = Math.min(Math.ceil((d?.description ?? "").length / 45) || 1, 6)
          if (collapsedFan) return 110 + lines * 20 + 30
          const ports = Math.max(d?.in?.length ?? 0, d?.out?.length ?? 0)
          return 150 + lines * 20 + 26 + ports * 26
        }
        const heights = list.map(estH)
        const spots = fanPositions(
          { x: node.ui.x, y: node.ui.y, w: node.ui.w ?? 300, h: node.ui.h ?? 220 },
          heights,
          rects,
          24,
          "in",
        )
        const placements = list.map((sug, i) => ({
          key: `prev-${node.id}-${i}-${sug.type}`,
          srcId: node.id,
          type: sug.type,
          label: sug.label || sug.type,
          confidence: sug.confidence ?? 0,
          rank: i + 1,
          connect: sug.connect,
          x: spots[i].x,
          y: spots[i].y,
          h: heights[i],
          unavailable: false,
          dir: "in" as const,
        }))
        setGhosts((prev) => {
          if (opts?.append && prev) {
            const keys = new Set(prev.sugs.map((sg) => sg.key))
            return {
              sourceId: prev.sourceId,
              sugs: [...prev.sugs, ...placements.filter((sg) => !keys.has(sg.key))],
            }
          }
          /* wholesale replace of the predecessor direction for this
           * click generation — forward ghosts are untouched, they
           * answer the other question */
          const rest = (prev?.sugs ?? []).filter((sg) => sg.dir !== "in")
          return {
            sourceId: prev?.sourceId ?? node.id,
            sugs: [...rest, ...placements],
          }
        })
      })
      .catch((err) => {
        console.log("[rune] prev suggest failed — no copilot", err)
      })
  }

  /* wiring prediction — the graph-completion trigger. A manual drop
   * lands a node near kin it probably connects to; RUNE scores every
   * unwired pair both directions and the plausible ones render as
   * ghost wires. Everything validation-wise defers to checkEdge — the
   * exact rule a hand-drawn edge obeys — so a rendered wire is always
   * a legal one. */
  const fetchWires = (node: { id: string; ref: string; origin?: string }) => {
    const runeCfg = (doc.model.schema_hints?.rune ?? {}) as { enabled?: boolean }
    if (runeCfg.enabled === false) return
    const droppedType = node.origin ?? node.ref
    fetchWirePairs(enumerateWirePairs(doc.model, node), droppedType)
  }

  /* the shared fetch+select pipeline behind every wiring trigger —
   * drop fans out pairs around the new node, multi-select fans them
   * out across the marked subgraph; both land in the same overlay */
  const fetchWirePairs = (
    pairs: { source_type: string; target_type: string; srcId: string; dstId: string }[],
    label: string
  ) => {
    const live = pairs.filter(
      (q) => !suppressedWires.current.has([q.srcId, q.dstId].sort().join("~"))
    )
    if (!live.length) return
    pairs = live
    const seq = ++wireSeq.current
    api
      .runeWiring({
        pairs: pairs.map(({ source_type, target_type }) => ({ source_type, target_type })),
      })
      .then((res) => {
        if (seq !== wireSeq.current) return
        // validate against the LIVE model — the drop's apply() has long
        // landed by the time the response arrives, and hand-wiring in
        // between must not race a stale snapshot
        const cur = useCanvas.getState().docs[tab.id]?.model
        if (!cur) return
        const wires = selectGhostWires(pairs, res.pairs ?? [], cur)
        console.log(
          `[rune] wiring ${label} → ${wires.length} edge suggestion(s)`,
          wires.map((w) => `${w.srcType}→${w.dstType} (${Math.round(w.confidence * 100)}%)`)
        )
        wires.forEach((w, i) =>
          void api
            .runeFeedback({
              kind: "impression",
              source_type: w.srcType,
              candidate_type: w.dstType,
              task: "wiring",
              rank_shown: i + 1,
            })
            .catch(() => {})
        )
        setGhostWires(wires)
      })
      .catch(() => {
        // same posture as ghost nodes — no copilot is silence, never an error
      })
  }

  /* multi-select wiring trigger — marking 2+ nodes asks the implicit
   * question "how do these connect?". Debounced because shift+clicking
   * a selection together is a burst of selection events; only the
   * settled state evaluates. Gated like the click trigger — selecting
   * is click-driven intent. Reads the live store inside the timer so a
   * stale render closure can't fire on an outdated graph. */
  const scheduleSelectionWiring = () => {
    if (selWireTimer.current) clearTimeout(selWireTimer.current)
    selWireTimer.current = setTimeout(() => {
      const cur = useCanvas.getState().docs[tab.id]
      if (!cur) return
      const runeCfg = (cur.model.schema_hints?.rune ?? {}) as {
        enabled?: boolean
        on_click?: boolean
      }
      if (runeCfg.enabled === false || runeCfg.on_click === false) return
      const ids = (cur.selected ?? []).filter(
        (id) => !id.startsWith("ghost-") && cur.model.nodes.some((n) => n.id === id)
      )
      if (ids.length < 2) return
      fetchWirePairs(enumerateSelectionPairs(cur.model, ids), `selection(${ids.length})`)
    }, 400)
  }

  /* continuous wiring prediction — the trigger gaps were the bug:
   * drop and multi-select are events, but a graph full of unwired
   * nodes loaded from disk fires neither, so good connections sat
   * silent. any model change (the resync effect is the chokepoint,
   * it fires on load too) re-evaluates every unwired pair, debounced.
   * the suppression memory keeps dismissed wires from resurrecting */
  const scheduleGraphWiring = () => {
    if (graphWireTimer.current) clearTimeout(graphWireTimer.current)
    graphWireTimer.current = setTimeout(() => {
      const cur = useCanvas.getState().docs[tab.id]
      if (!cur) return
      const runeCfg = (cur.model.schema_hints?.rune ?? {}) as { enabled?: boolean }
      if (runeCfg.enabled === false) return
      const ids = cur.model.nodes.map((n) => n.id)
      if (ids.length < 2) return
      fetchWirePairs(enumerateSelectionPairs(cur.model, ids), "graph")
    }, 800)
  }

  graphWireFn.current = scheduleGraphWiring

  /* accepting a wire IS the user wiring source→target — so it reports
   * as a transition (the server's strongest signal, which internally
   * logs the accept too) rather than a bare feedback event */
  const acceptWire = (key: string) => {
    const w = ghostWires.find((x) => x.key === key)
    if (!w) return
    const cur = useCanvas.getState().docs[tab.id]?.model
    if (!cur) return
    const from = joinRef(w.srcId, w.srcPort)
    const to = joinRef(w.dstId, w.dstPort)
    // re-validate at commit time — the graph may have shifted since render
    if (checkEdge(cur, from, to) === null) apply([{ op: "add_edge", from, to }])
    void api
      .runeTransition({ source_type: w.srcType, target_type: w.dstType })
      .catch(() => {})
    setGhostWires((ws) => ws.filter((x) => x.key !== key))
  }

  const suppressPair = (w: { srcId: string; dstId: string }) =>
    suppressedWires.current.add([w.srcId, w.dstId].sort().join("~"))

  const rejectWire = (key: string) => {
    const w = ghostWires.find((x) => x.key === key)
    if (!w) return
    void api
      .runeFeedback({
        kind: "reject",
        source_type: w.srcType,
        candidate_type: w.dstType,
        task: "wiring",
      })
      .catch(() => {})
    const rw = ghostWires.find((x) => x.key === key)
    if (rw) suppressPair(rw)
    setGhostWires((ws) => ws.filter((x) => x.key !== key))
  }

  /* click-driven suggestions — the ONLY trigger. A click is explicit
   * intent; drops and idle selections stay quiet. Leaf nodes only:
   * clicking a wired node is mid-graph editing, not continuation. */
  const onNodeClickSuggest = (e: unknown, flowNode: { id: string }) => {
    // a modified click is multi-select accumulation, not a suggestion
    // request — ghosts spawning on every shift+click would be chaos
    const me = e as { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }
    if (me.shiftKey || me.metaKey || me.ctrlKey) return
    if (flowNode.id.startsWith("ghost-")) {
      setGhostOpen((prev) => {
        const next = new Set(prev)
        if (next.has(flowNode.id)) next.delete(flowNode.id)
        else next.add(flowNode.id)
        return next
      })
      return
    }
    const node = doc.model.nodes.find((n) => n.id === flowNode.id)
    if (!node) return
    const wiredOut = doc.model.edges.some(
      (e) => e.from === flowNode.id || e.from.startsWith(`${flowNode.id}.`)
    )
    if (wiredOut) return
    if (((doc.model.schema_hints?.rune ?? {}) as { on_click?: boolean }).on_click === false)
      return
    fetchGhosts(node)
  }

  /* background click dismisses — the universal "not interested"
   * gesture; no waiting out the timer */
  const onPaneClickDismiss = () => {
    ghostWires.forEach(suppressPair)
    if (ghostWires.length) {
      ghostWires.forEach((w) =>
        void api
          .runeFeedback({
            kind: "ignore",
            source_type: w.srcType,
            candidate_type: w.dstType,
            task: "wiring",
          })
          .catch(() => {})
      )
      setGhostWires([])
    }
    if (!ghosts) return
    if (ghostTimer.current) clearTimeout(ghostTimer.current)
    const src = doc.model.nodes.find((n) => n.id === ghosts.sourceId)
    const st = (src?.origin ?? src?.ref) as string
    ghosts.sugs.forEach((sg) =>
      void api
        .runeFeedback({ kind: "ignore", source_type: st, candidate_type: sg.type })
        .catch(() => {})
    )
    setGhosts(null)
  }

  /* chain exploration — the ghost becomes the new source: suggestions
   * for ITS type fan out beyond it, appended to the existing fan so
   * the whole previewed branch stays visible */
  const continueGhost = (g: GhostSug) => {
    const def = nodeDef(g.type)
    if (!def) return
    const pseudo = {
      id: `ghost-${g.key}`,
      ref: def.ref ?? g.type,
      origin: g.type.startsWith("custom:") ? g.type : undefined,
      ui: { x: g.x, y: g.y, w: 300 },
    }
    /* the arrow points the way the chain grows: forward ghosts ask what
     * comes next, predecessor ghosts ask what feeds THEM — the upstream
     * walk mirrors the downstream one generation by generation */
    if (g.dir === "in") fetchPrevGhosts(pseudo, { append: true })
    else fetchGhosts(pseudo, { append: true })
  }

  const acceptGhost = (g: GhostSug) => {
    if (!ghosts) return
    /* predecessor accept — single node, wire ghost→source. no chain:
     * upstream fans don't chain, so the materialization is exactly the
     * one card and the one edge it previewed */
    if (g.dir === "in") {
      /* upstream chain-accept — the mirror of the forward walk. the
       * chain array orders closest-to-real first: accepting a deep
       * predecessor materializes the whole upstream path down to the
       * clicked node, each hop wired ghost→downstream exactly as the
       * preview promised */
      const chain: GhostSug[] = [g]
      let cur: GhostSug = g
      while (cur.srcId?.startsWith("ghost-")) {
        const parent = ghosts.sugs.find((x) => x.key === cur.srcId!.slice(6))
        if (!parent) break
        chain.unshift(parent)
        cur = parent
      }
      const ops: GraphOp[] = []
      let downstreamId = chain[0].srcId!
      const downReal = doc.model.nodes.find((n) => n.id === downstreamId)
      let downstreamType = (downReal?.origin ?? downReal?.ref) as string
      let downstreamIns = [
        ...(downReal?.in ?? []),
        ...(nodeDef(downstreamType)?.in ?? []).filter(
          (d) => !(downReal?.in ?? []).some((pp) => pp.id === d.id)
        ),
      ]
      for (const sg of chain) {
        const def = nodeDef(sg.type)
        if (!def) return
        const nid = rid("n")
        ops.push({
          op: "add_node",
          node: { ...instantiate(def, { x: sg.x, y: sg.y }), id: nid },
        })
        if (sg.connect) {
          const hasOut = (def.out ?? []).some((pp) => pp.id === sg.connect!.source_port)
          const hasIn = downstreamIns.some((pp) => pp.id === sg.connect!.target_port)
          if (hasOut && hasIn)
            ops.push({
              op: "add_edge",
              from: joinRef(nid, sg.connect.source_port),
              to: joinRef(downstreamId, sg.connect.target_port),
            })
        }
        void api
          .runeFeedback({
            kind: "accept",
            source_type: sg.type,
            candidate_type: downstreamType,
            task: "prev",
          })
          .catch(() => {})
        downstreamId = nid
        downstreamType = sg.type
        downstreamIns = def.in ?? []
      }
      apply(ops)
      if (ghostTimer.current) clearTimeout(ghostTimer.current)
      setGhosts(null)
      ghostSeq.current++
      return
    }
    /* chain-accept: accepting a deep ghost materializes its ENTIRE
     * ancestor path — every node and hop edge in one op batch — so the
     * real graph lands exactly as the previewed branch promised. Walk
     * srcId backwards root←leaf, then build ops root→leaf. */
    const chain: GhostSug[] = [g]
    let cur: GhostSug = g
    while (cur.srcId?.startsWith("ghost-")) {
      const parent = ghosts.sugs.find((x) => x.key === cur.srcId!.slice(6))
      if (!parent) break
      chain.unshift(parent)
      cur = parent
    }
    const srcNode = doc.model.nodes.find((n) => n.id === ghosts.sourceId)
    if (!srcNode) return
    const srcDef = nodeDef(srcNode.origin ?? srcNode.ref)
    const ops: GraphOp[] = []
    let prevRealId = srcNode.id
    let prevType = (srcNode.origin ?? srcNode.ref) as string
    let prevOuts = [
      ...(srcNode.out ?? []),
      ...(srcDef?.out ?? []).filter(
        (d) => !(srcNode.out ?? []).some((pp) => pp.id === d.id)
      ),
    ]
    for (const sg of chain) {
      const def = nodeDef(sg.type)
      if (!def) return
      const nid = rid("n")
      ops.push({
        op: "add_node",
        node: { ...instantiate(def, { x: sg.x, y: sg.y }), id: nid },
      })
      if (sg.connect) {
        /* per-hop structural validation — the same rule the filter
         * applies, re-checked at materialization time because defs can
         * resolve differently hop to hop */
        const hasOut = prevOuts.some((pp) => pp.id === sg.connect!.source_port)
        const hasIn = (def.in ?? []).some((pp) => pp.id === sg.connect!.target_port)
        if (hasOut && hasIn)
          ops.push({
            op: "add_edge",
            from: joinRef(prevRealId, sg.connect.source_port),
            to: joinRef(nid, sg.connect.target_port),
          })
      }
      void api
        .runeFeedback({
          kind: "accept",
          source_type: prevType,
          candidate_type: sg.type,
        })
        .catch(() => {})
      prevRealId = nid
      prevType = sg.type
      prevOuts = def.out ?? []
    }
    apply(ops)
    // the user picked their branch — the alternatives were exclusive
    if (ghostTimer.current) clearTimeout(ghostTimer.current)
    setGhosts(null)
    ghostSeq.current++
  }

  const rejectGhost = (key: string) =>
    setGhosts((g) => {
      if (!g) return g
      const dead = g.sugs.find((sg) => sg.key === key)
      if (dead) {
        const src = doc.model.nodes.find((n) => n.id === g.sourceId)
        const st = (src?.origin ?? src?.ref) as string
        /* pair order follows the wire the ghost previewed: predecessors
         * feed the source, continuations follow it — the sparse delta
         * suppresses the exact evidence the user was shown */
        const backward = dead.dir === "in"
        void api
          .runeFeedback({
            kind: "reject",
            source_type: backward ? dead.type : st,
            candidate_type: backward ? st : dead.type,
            task: backward ? "prev" : "next",
          })
          .catch(() => {})
      }
      /* the branch dies with its root: a chained child only ever
       * previewed a world where its parent exists — reject the parent
       * and the children are orphans pointing at nothing. walks the
       * srcId links, so it cascades in whichever direction the branch
       * grew; siblings rooted at the real node are never descendants */
      const rm = new Set([key])
      let grew = true
      while (grew) {
        grew = false
        for (const sg of g.sugs) {
          if (rm.has(sg.key)) continue
          if (sg.srcId?.startsWith("ghost-") && rm.has(sg.srcId.slice(6))) {
            rm.add(sg.key)
            grew = true
          }
        }
      }
      const sugs = g.sugs.filter((sg) => !rm.has(sg.key))
      return sugs.length ? { ...g, sugs } : null
    })

  /* ghosts live only while their source node does — deleting (or
   * undoing) the source drops the whole overlay with it */
  const liveGhosts =
    ghosts && doc.model.nodes.some((n) => n.id === ghosts.sourceId)
      ? ghosts
      : null
  const liveCount = liveGhosts?.sugs.length ?? 0
  if (liveCount !== ghostOverlayLogged.current) {
    ghostOverlayLogged.current = liveCount
    console.log(`[rune v3] overlay compute — ${liveCount} ghost(s) feeding xyflow`)
  }
  const ghostFlowEdges: Edge[] = (liveGhosts?.sugs ?? [])
    .filter((sg) => sg.connect)
    .map((sg) => ({
      id: `ghoste-${sg.key}`,
      /* predecessor ghosts wire ghost→node — they feed the source
       * rather than continuing it, so the edge direction inverts */
      source: sg.dir === "in" ? `ghost-${sg.key}` : (sg.srcId ?? liveGhosts!.sourceId),
      sourceHandle: sg.connect!.source_port,
      target: sg.dir === "in" ? (sg.srcId ?? liveGhosts!.sourceId) : `ghost-${sg.key}`,
      targetHandle: sg.connect!.target_port,
      animated: true,
      selectable: false,
      focusable: false,
      style: (() => {
        if (!hoverGhost) return { strokeDasharray: "5 5", opacity: 0.5 }
        const chain = new Set([hoverGhost])
        let cur = liveGhosts!.sugs.find((x) => x.key === hoverGhost)
        while (cur?.srcId?.startsWith("ghost-")) {
          const pk = cur.srcId.slice(6)
          if (chain.has(pk)) break
          chain.add(pk)
          cur = liveGhosts!.sugs.find((x) => x.key === pk)
        }
        return chain.has(sg.key)
          ? {
              strokeDasharray: "5 5",
              opacity: 1,
              strokeWidth: 2.5,
              stroke: "var(--primary)",
            }
          : { strokeDasharray: "5 5", opacity: 0.5 }
      })(),
    }))

  /* live wires re-validate EVERY render against checkEdge — an endpoint
   * deleted, the input occupied by a hand-drawn edge, or the pair wired
   * for real all quietly drop the suggestion, because a ghost wire that
   * couldn't legally exist is worse than none */
  const liveWires = ghostWires.filter((w) => {
    if (
      !doc.model.nodes.some((n) => n.id === w.srcId) ||
      !doc.model.nodes.some((n) => n.id === w.dstId)
    )
      return false
    return (
      checkEdge(
        doc.model,
        joinRef(w.srcId, w.srcPort),
        joinRef(w.dstId, w.dstPort)
      ) === null
    )
  })
  const ghostWireEdges: Edge[] = liveWires.map((w) => ({
    id: `ghostw-${w.key}`,
    source: w.srcId,
    sourceHandle: w.srcPort,
    target: w.dstId,
    targetHandle: w.dstPort,
    type: "ghostWire" as const,
    animated: true,
    selectable: false,
    focusable: false,
    data: {
      confidence: w.confidence,
      onAccept: () => acceptWire(w.key),
      onReject: () => rejectWire(w.key),
    },
  }))

  /* RF's local select changes must land in doc.selected in the SAME
   * event, not later via onSelectionChange: any model→flow resync in
   * between (e.g. a collapse toggle — the chevron click also selects the
   * node) rebuilt the node from the stale doc.selected, un-selecting it;
   * RF then reported the flip and the two fought forever (update-depth
   * crash). With doc.selected current, the resync agrees with RF. */
  const syncSelection = (
    changes: (NodeChange<FlowNode> | EdgeChange<Edge>)[]
  ) => {
    const sel = changes.filter(
      (c): c is Extract<typeof c, { type: "select" }> => c.type === "select"
    )
    if (!sel.length) return
    const next = new Set(useCanvas.getState().docs[tab.id]?.selected ?? [])
    for (const c of sel) {
      if (c.id.startsWith("ghost-")) continue
      if (c.selected) next.add(c.id)
      else next.delete(c.id)
    }
    useCanvas.getState().select(tab.id, [...next])
    scheduleSelectionWiring()
  }

  const onNodesChange = (changes: NodeChange<FlowNode>[]) => {
    // gesture-state (position/selection/dimensions) applies locally —
    // dropping dimensions changes is what made nodes re-measure/flash
    setNodes((ns) => applyNodeChanges(changes, ns))
    syncSelection(changes)
    /* ghost drops persist into ghost state — ghosts live outside the
     * model, so without this the next resync of any kind (selection,
     * polling, wiring evaluation) re-fabricated them at fan position
     * and a dragged card snapped home seconds later. chain-accept
     * materializes at sg.x/sg.y too, so the drop position is also
     * exactly where the real node lands */
    const ghostDrops = changes.filter(
      (c): c is NodePositionChange =>
        c.type === "position" &&
        c.id.startsWith("ghost-") &&
        c.dragging === false &&
        !!c.position
    )
    if (ghostDrops.length)
      setGhosts((prev) =>
        prev
          ? {
              ...prev,
              sugs: prev.sugs.map((sg) => {
                const mv = ghostDrops.find((c) => c.id === `ghost-${sg.key}`)
                return mv && mv.type === "position" && mv.position
                  ? { ...sg, x: mv.position.x, y: mv.position.y }
                  : sg
              }),
            }
          : prev
      )
    const removes = changes
      .filter((c) => c.type === "remove")
      .map((c) => c.id)
      .filter((id) => !id.startsWith("ghost-"))
    // incident edges die by cascade inside remove_node — optional skips
    // their change events arriving as spurious remove_edge errors
    if (removes.length)
      apply(removes.map((id): GraphOp => ({ op: "remove_node", id, optional: true })))
  }

  const onEdgesChange = (changes: EdgeChange<Edge>[]) => {
    setEdges((es) => applyEdgeChanges(changes, es))
    syncSelection(changes)
    const removes = changes.filter((c) => c.type === "remove").map((c) => c.id)
    if (removes.length)
      apply(removes.map((id): GraphOp => ({ op: "remove_edge", id, optional: true })))
  }

  const onConnect = (c: Connection) => {
    if (!c.source || !c.target || !c.sourceHandle || !c.targetHandle) return
    apply([
      {
        op: "add_edge",
        from: joinRef(c.source, c.sourceHandle),
        to: joinRef(c.target, c.targetHandle),
      },
    ])
    /* the flywheel's other half — a hand-drawn wire is the strongest
     * learning signal there is, and it's exactly what teaches RUNE the
     * user-authored types its corpus never sees. Ghost endpoints can't
     * connect (their handles are inert), but guard anyway */
    if (!c.source.startsWith("ghost-") && !c.target.startsWith("ghost-")) {
      const runeCfg = (doc.model.schema_hints?.rune ?? {}) as { enabled?: boolean }
      if (runeCfg.enabled !== false) {
        const src = doc.model.nodes.find((n) => n.id === c.source)
        const dst = doc.model.nodes.find((n) => n.id === c.target)
        if (src && dst)
          void api
            .runeTransition({
              source_type: (src.origin ?? src.ref) as string,
              target_type: (dst.origin ?? dst.ref) as string,
            })
            .catch(() => {})
        // Snapshot the live graph after a real wire so RUNE sees the
        // full node/edge set without waiting for an explicit Save.
        const live = useCanvas.getState().docs[tab.id]
        const text = useCanvas.getState().serialize(tab.id)
        if (text && live?.model?.id) {
          try {
            const graph = JSON.parse(text) as Record<string, unknown>
            void api
              .runeSnapshot({
                canvas_id: String(live.model.id),
                title: live.model.name || undefined,
                graph,
              })
              .catch(() => {})
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  const isValidConnection = (conn: Edge | Connection) => {
    if (!model || !conn.source || !conn.target || !conn.sourceHandle || !conn.targetHandle)
      return false
    return (
      checkEdge(
        model,
        joinRef(conn.source, conn.sourceHandle),
        joinRef(conn.target, conn.targetHandle),
        { ignoreEdgeId: rewiringEdge.current ?? undefined }
      ) === null
    )
  }

  /* the tab's health frames the canvas — red for a failed/unreachable
   * run, amber while dirty (unsaved). Clean file = NO border at all:
   * no green after a completed run, no primary while one runs. A real
   * border, not a ring — inset box-shadow paints below the ReactFlow
   * pane and disappears against dark backgrounds. */
  const runState = doc.run?.status
  const frameRing = cn(
    "border-2 transition-colors",
    runState === "failed" || runState === "unreachable"
      ? "border-destructive/60"
      : tab.dirty
        ? "border-amber-500/50"
        : "border-transparent"
  )

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      tabIndex={-1}
      // capture phase: a focused/selected node lets React Flow's own
      // keydown handlers stop propagation before the bubble reaches us —
      // ctrl+s/undo would silently die. Capture runs top-down, before RF.
      onKeyDownCapture={(e) => {
        const mod = e.metaKey || e.ctrlKey
        // ctrl+s saves even while a node's param input owns focus —
        // it has no text-editing meaning, and letting it through
        // pops the browser's Save Page dialog
        if (mod && e.key === "s") {
          e.preventDefault()
          void saveTab(tab.id)
          return
        }
        // a param input owns its own text undo — canvas shortcuts
        // must not fire while typing inside a field
        if ((e.target as HTMLElement).closest("input, textarea, [contenteditable=true]"))
          return
        /* shift+a — bare quick-add at the cursor: same bubble a dropped
         * edge opens, just without a socket to wire from */
        if (!mod && e.shiftKey && e.key.toLowerCase() === "a") {
          e.preventDefault()
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
          const p = mousePos.current ?? {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          }
          qa.openAt(p.x, p.y)
          return
        }
        if (mod && !e.shiftKey && e.key === "z") {
          e.preventDefault()
          useCanvas.getState().undo(tab.id)
        } else if ((mod && e.shiftKey && e.key === "z") || (mod && e.key === "y")) {
          e.preventDefault()
          useCanvas.getState().redo(tab.id)
        } else if (mod && !e.shiftKey && e.key === "a") {
          /* select all — nodes AND edges, so select-all + delete is the
           * standard clear-the-canvas gesture. Ghosts are overlay-only:
           * they can't be in the model, so they can't be in the list.
           * doc.selected is the authoritative half — the resync effect
           * (which depends on it) propagates the flags into xyflow. */
          e.preventDefault()
          useCanvas.getState().select(tab.id, [
            ...doc.model.nodes.map((n) => n.id),
            ...doc.model.edges.map((ed) => ed.id),
          ])
        } else if (!mod && e.key === "Escape" && !qa.open) {
          // escape clears the selection — but not while quick-add owns
          // the keyboard: its escape means close-the-menu
          useCanvas.getState().select(tab.id, [])
        }
      }}
    >
      <CanvasChrome tab={tab} onOrganized={repositionGhosts} />
      <div
        data-tour="canvas-frame"
        className={cn("relative min-h-0 flex-1", frameRing)}
        onMouseMove={(e) => {
          mousePos.current = { x: e.clientX, y: e.clientY }
        }}
        onDragOver={(e) => {
          const t = e.dataTransfer.types
          if (
            t.includes(NODE_DRAG_MIME) ||
            t.includes(FILE_DRAG_MIME) ||
            t.includes(ENV_DRAG_MIME)
          ) {
            e.preventDefault()
            // DON'T stopPropagation on dragover — the pane layer still
            // needs the event so its split-zone check can see the target
            // is inside .react-flow and suppress its overlay
            e.dataTransfer.dropEffect = "copy"
          }
        }}
        onDrop={(e) => {
          console.log("[rune v3] canvas drop, mimes:", [...e.dataTransfer.types])
          // file/folder from the explorer or an env from the package
          // manager → a String node holding the path — stopPropagation
          // so the pane drop-zone doesn't ALSO open the file as a tab
          const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })
          const stringNode = (value: string, label: string) => {
            const def = nodeDef("sys:data:string")
            if (!def) return
            apply([
              {
                op: "add_node",
                node: {
                  ...instantiate(def, pos),
                  // titles read as identifiers — my-file → my_file
                  label: label.replace(/-/g, "_"),
                  params: { value },
                },
              },
            ])
          }
          const file = e.dataTransfer.getData(FILE_DRAG_MIME)
          if (file) {
            e.preventDefault()
            e.stopPropagation()
            const { path, title, abs } = JSON.parse(file) as {
              path: string
              title: string
              abs?: string
            }
            // a .runbook/.blueprint drop instantiates the Blueprint node
            // itself, pre-wired to that file — not a bare path string
            if (/\.(runbook|blueprint)$/i.test(path)) {
              const def = nodeDef("sys:blueprint:runbook")
              if (!def) return
              const node = {
                ...instantiate(def, pos),
                id: rid("n"), // pre-assign — the iface probe needs it
                label: title.replace(/-/g, "_").replace(/\.(runbook|blueprint)$/i, ""),
                params: { path },
              }
              apply([{ op: "add_node", node }])
              // the card inspects on pick — a drop must do it too, else
              // the interface maps stay empty until re-picked
              if (tab.ws)
                api
                  .orchInspect(tab.ws, path)
                  .then((r) =>
                    apply([
                      {
                        op: "set_param",
                        id: node.id,
                        key: "iface",
                        value: { inputs: r.inputs, outs: r.outs },
                      },
                    ])
                  )
                  .catch(() => {})
              return
            }
            stringNode(abs ?? path, title)
            return
          }
          const env = e.dataTransfer.getData(ENV_DRAG_MIME)
          if (env) {
            e.preventDefault()
            e.stopPropagation()
            const e2 = JSON.parse(env) as {
              id: string
              path: string
              name: string
              manager?: string
            }
            stringNode(e2.path || e2.id, e2.name)
            return
          }
          const raw = e.dataTransfer.getData(NODE_DRAG_MIME)
          if (!raw) return
          e.preventDefault()
          const { ref } = JSON.parse(raw) as { ref: string }
          const def = nodeDef(ref)
          if (!def) return
          const node = { ...instantiate(def, pos), id: rid("n") }
          const res = apply([{ op: "add_node", node }])
          console.log(
            "[rune v3] add_node apply →",
            JSON.stringify({
              applied: res.applied.map((r) => r.op.op),
              rejected: res.rejected.map((r) => r.error.code),
            })
          )
          if (((doc.model.schema_hints?.rune ?? {}) as { on_drop?: boolean }).on_drop !== false) {
            fetchGhosts(node)
            fetchWires(node)
          }
        }}
      >
        {/* one provider covers every node card's Radix tooltips —
         * PortRow's plug affordance crashes without it */}
        <TooltipProvider delayDuration={300}>
        <ReactFlow
          colorMode={mode}
          nodes={nodes}
          edges={
            ghostFlowEdges.length || ghostWireEdges.length
              ? [...edges, ...ghostFlowEdges, ...ghostWireEdges]
              : edges
          }
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onNodeClick={onNodeClickSuggest}
          onPaneClick={onPaneClickDismiss}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onConnectEnd={qa.onConnectEnd}
          // drag an existing edge's endpoint onto another socket to
          // rewire — one op batch, so undo restores both halves atomically
          onReconnectStart={(_, edge) => {
            rewiringEdge.current = edge.id
          }}
          onReconnectEnd={() => {
            rewiringEdge.current = null
          }}
          onReconnect={(oldEdge, conn) => {
            if (!conn.source || !conn.target || !conn.sourceHandle || !conn.targetHandle) return
            // rewire_edge keeps the edge's id + passthrough fields and
            // lands as ONE undoable op (remove+add would drop both)
            apply([
              {
                op: "rewire_edge",
                id: oldEdge.id,
                from: joinRef(conn.source, conn.sourceHandle),
                to: joinRef(conn.target, conn.targetHandle),
              },
            ])
          }}
          isValidConnection={isValidConnection}
          // double-click an edge → delete it through the op pipeline
          // (undoable), same as Delete-on-selection
          onEdgeDoubleClick={(_e, edge) =>
            apply([{ op: "remove_edge", id: edge.id, optional: true }])
          }
          onNodeDragStop={(_e, _n, dragged) => {
            apply(
              dragged.map(
                (n): GraphOp => ({
                  op: "move_node",
                  id: n.id,
                  x: n.position.x,
                  y: n.position.y,
                })
              )
            )
          }}
          // no onSelectionChange: selection syncs from the `select`
          // changes in onNodesChange/onEdgesChange (see syncSelection).
          // onSelectionChange fires later with a stale snapshot and would
          // overwrite the fresh doc.selected — that flip-flop was the
          // collapse update-depth crash
          onMoveEnd={(_e, vp) =>
            useCanvas.getState().setView(tab.id, {
              pan: { x: vp.x, y: vp.y },
              zoom: vp.zoom,
            })
          }
          // pane dblclick zoom races the edge-delete dblclick — both
          // fire, and a delete + a surprise zoom jolt is awful
          zoomOnDoubleClick={false}
          deleteKeyCode={["Backspace", "Delete"]}
          multiSelectionKeyCode={["Shift", "Meta"]}
          connectionRadius={30}
          defaultViewport={{
            x: doc.view.pan.x,
            y: doc.view.pan.y,
            zoom: doc.view.zoom,
          }}
          minZoom={0.2}
          maxZoom={2}
          onlyRenderVisibleElements
          proOptions={{ hideAttribution: true }}
          className="bg-content"
          /* RF's own stylesheet paints background-color (unlayered —
           * it beats tailwind utilities), so the surface goes through
           * its theme var instead of a bg-* class */
          style={{ "--xy-background-color": "var(--content)" } as CSSProperties}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1}
            color={mode === "dark" ? "#3f3f46" : "#d4d4d8"}
          />
          <Controls
            showInteractive={false}
            className="!overflow-hidden !rounded-md !border !border-border !bg-popover !shadow-none [&_button]:!border-b [&_button]:!border-border [&_button]:!bg-popover [&_button]:!fill-muted-foreground [&_button:hover]:!bg-accent [&_button:last-child]:!border-b-0"
          />
          {doc?.model.schema_hints?.minimap !== false && (
            <MiniMap
              pannable
              zoomable
              className="!rounded-md !border !border-border !bg-popover"
              maskColor={mode === "dark" ? "rgba(0,0,0,0.6)" : "rgba(255,255,255,0.6)"}
              bgColor={mode === "dark" ? "#18181b" : "#fafafa"}
              nodeColor={(n) =>
                dtypeInfo(
                  (n as FlowNode).data?.node?.out[0]?.dtype ?? "any"
                ).color
              }
            />
          )}
        </ReactFlow>
        {model && model.nodes.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-muted-foreground/60">
            Drag a node from the Nodes panel — or press Shift+A to add here
          </div>
        )}
        {qa.open && (
          <QuickAddMenu
            x={qa.open.x}
            y={qa.open.y}
            items={qa.items}
            loading={qa.loading}
            files={qa.files}
            filesLoading={qa.filesLoading}
            onQueryChange={qa.onQueryChange}
            dir={qa.open.from?.dir}
            onSelect={qa.select}
            onClose={qa.close}
          />
        )}
        </TooltipProvider>
      </div>
    </div>
  )
}

export function CanvasEditor({ tab }: { tab: PaneTab }) {
  return (
    <ReactFlowProvider>
      <CanvasInner tab={tab} />
    </ReactFlowProvider>
  )
}
