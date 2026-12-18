/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The canvas node — DOM nodes (not WebGL) so params are real inputs and
 * text selection works. Typed sockets render as colored handles; params
 * edit straight into the model via set_param ops. */

import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  Handle,
  NodeResizer,
  NodeResizeControl,
  Position,
  ResizeControlVariant,
  useReactFlow,
  useUpdateNodeInternals,
  type NodeProps,
  type Node,
} from "@xyflow/react"
import {
  Cable,
  ChevronDown,
  ChevronRight,
  Code,
  Copy,
  Crosshair,
  Loader2,
  Lock,
  Unlock,
  NotebookPen,
  Pencil,
  Play,
  Puzzle,
  Square,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { cn } from "@/lib/utils"
import { DATA_ACCENTS, CUSTOM_STRIPE, LANG_STRIPES, dtypeInfo, patternFor } from "./model/dtypes"
import { useNodePattern } from "@/lib/appearance"
import { nodeDef } from "./model/registry"
import { convertibleInputs, exampleFromDescription, planDefaultNodes } from "./model/default-nodes"
import { customDef, setCustomNodes } from "./model/custom"
import { nodeIcon } from "./icons"
import { useCanvas } from "./store"
import { useChat } from "@/stores/chat"
import { requestChatFocus } from "@/lib/chat-focus"
import { tokenFor } from "@/lib/mentions"
import { useUi } from "@/stores/ui"
import { castNodeById, refreshNodeLogs, stopNodeRunById, toggleNodeLogs } from "./run"
import { portHandleCls } from "./port-handle"
import {
  CONSOLE_MIN_PX,
  LANG_BADGE,
  NodeStatusPill,
  ParamRow,
  PortRow,
  VIEWER_MIN_PX,
  nodeLang,
  paramDtype,
} from "./flow-node-parts"
import { ImageOutputs, LogLine, RouterDecision, TableOutputs } from "./node-output"
import { NodeCodeDialog } from "./node-code-dialog"
import { ViewerOutput, viewerSpecOf } from "./viewers/viewer-output"
import { SpecFields } from "./viewers/spec-fields"
import { RouterFields } from "./blueprints/router-fields"
import { BlueprintFields } from "./blueprints/blueprint-fields"
import { GateFields } from "./blueprints/gate-fields"
import { NotebookFields } from "./blueprints/notebook-fields"
import { KetcherFields } from "./chem/ketcher-fields"
import { SendToNotebookDialog } from "./send-to-notebook-dialog"
import { toggleCollapse as toggleNodeCollapse, setNodeUi } from "./ui-state"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useWorkbench } from "@/lib/workbench"
import { api, type OrchNodeOutput } from "@/lib/api"
import { toast } from "sonner"
import type { GraphOp } from "./model/ops"
import type { RunbookNode } from "./model/types"

export type FlowNodeData = {
  node: RunbookNode
  tabId: string
  agent?: boolean
  collapsed?: boolean
  /** node_run status from the doc's latest run — drives ▶ → spinner,
   *  the status pill above the card, and the status dot */
  runState?: string
  /** attempt timing from the aggregate — the pill shows elapsed (live
   *  while running, final when ended); absent while queued */
  runTime?: { started_at?: string | null; ended_at?: string | null }
  /** this node's log console is open + its tail lines */
  logsOpen?: boolean
  logs?: string[]
  /** committed output ports — viewer nodes render theirs, logs carry
   * the rest of the story */
  outputs?: OrchNodeOutput[]
  /** failure headline — shown in the console when a node died without
   * writing output (dispatch errors leave stdout.log empty) */
  nodeError?: string
  /** 1-based execution position in the graph's topo order */
  orderNum?: number
}
export type FlowNode = Node<FlowNodeData, "sorcery">

function slug(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

export const SorceryNode = memo(function SorceryNode({
  id,
  data,
  selected,
}: Pick<NodeProps<FlowNode>, "id" | "data" | "selected">) {
  const { node, tabId, agent, runState, runTime, logsOpen, logs, outputs, nodeError, orderNum } = data
  const running = runState === "running" || runState === "queued"
  // the console follows the tail — a log viewer that doesn't is just a
  // wall of text you manually scroll every refresh
  const logsRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = logsRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs, logsOpen])
  // collapse lives in the model (`ui.collapsed`, saved with the file) but
  // is written outside the op pipeline (ui-state.ts) — a resize_node op
  // re-entered the serialize→resync cycle synchronously and deadlocked
  // React's update-depth guard
  const collapsed = !!data.collapsed
  const toggleCollapse = () => toggleNodeCollapse(tabId, id)
  /* plugged handles — persisted in node.ui.plugs_in/plugs_out via the
   * same quiet-save path as collapse/output_open, so a marked handle
   * survives file saves and reopens. Experimental per-runbook
   * (schema_hints.experimental): the affordance only renders when the
   * file opts in — marks already in the file persist, just hidden. */
  const showPlug = useCanvas(
    (s) => s.docs[tabId]?.model.schema_hints?.experimental === true
  )
  const plugsIn = new Set(node.ui.plugs_in ?? [])
  const plugsOut = new Set(node.ui.plugs_out ?? [])
  const togglePlug = (dir: "in" | "out", portId: string) => {
    const cur = dir === "in" ? plugsIn : plugsOut
    const next = new Set(cur)
    if (next.has(portId)) next.delete(portId)
    else next.add(portId)
    setNodeUi(
      tabId,
      id,
      dir === "in"
        ? { plugs_in: [...next] }
        : { plugs_out: [...next] }
    )
  }
  /* lock = the whole card gains `nodrag` so xyflow never starts a drag
   * and text/output inside becomes selectable (Bio's CustomNode
   * mechanism — same double-click + context-menu toggle). Ephemeral by
   * design: it's an interaction affordance, not document state. */
  const [locked, setLocked] = useState(false)
  // collapsing swaps which Handle is mounted (param row ↔ summary row) —
  // tell ReactFlow to recompute edge endpoints after the swap, same
  // deferred-internals pattern the collapse toggle relies on
  const updateNodeInternals = useUpdateNodeInternals()
  useEffect(() => {
    if (!dataDtype) return
    const t = setTimeout(() => updateNodeInternals(id), 50)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapsed, id])
  // custom (pack-installed) nodes carry origin:"custom:<id>" — resolve
  // THEIR def for icon/description; node.ref is only the runtime ref.
  // Nodes dropped before the marker existed are recognized the other
  // way: only pack nodes carry a function_name param (builtin scripts
  // have just `code`, which is their editable body).
  const packRef =
    typeof node.origin === "string" && node.origin.startsWith("custom:")
      ? node.origin
      : undefined
  const packNode = packRef != null || node.params.function_name !== undefined
  // viewer node — the scene/viewconf IS its output; it should render
  // without the user having to open Output first
  const isViewer = node.ref.startsWith("sys:view:")
  // Output section initial state, once per mount. The file's saved
  // choice (`ui.output_open`) wins; with none, pack + viewer nodes open
  // it — the log/scene IS their visible product. This open is automatic
  // (persist:false): it must not write the file just because it was
  // opened. The user can still toggle it, and THAT is saved.
  const savedOutput = node.ui.output_open
  const autoOpened = useRef(false)
  useEffect(() => {
    if (autoOpened.current) return
    autoOpened.current = true
    if ((savedOutput ?? (packNode || isViewer)) && !logsOpen)
      void toggleNodeLogs(tabId, id, { persist: false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // a console already open when this node's run state lands (run
  // adopted after mount, or a fresh cast) needs one refresh to pull
  // its tail — polling only runs for live runs
  useEffect(() => {
    if (logsOpen && runState && (!logs || logs.length === 0))
      void refreshNodeLogs(tabId, id)
  }, [logsOpen, runState, logs, tabId, id])
  const def = (packRef ? customDef(packRef) : undefined) ?? nodeDef(node.ref)
  /* per-instance caption — `desc` (set_desc/agent) wins, then the
   * authored node's own `description` (the spec writes it onto the
   * node dict — derived from the function's docstring), else the
   * ref's catalog line */
  const nodeDesc =
    typeof node.desc === "string" && node.desc.trim()
      ? node.desc
      : typeof node.description === "string" && node.description.trim()
        ? node.description
        : def?.description
  /* connectable sockets = the node's serialized ports ∪ def-declared
   * ports not yet on it (a Structure saved before `file_path` shipped).
   * The handle must exist before an edge can land; wiring materializes
   * the port into the node via add_edge's backfill. */
  const inPorts = [
    ...node.in,
    ...(def?.in ?? []).filter((d) => !node.in.some((p) => p.id === d.id)),
  ]
  const outPorts = [
    ...node.out,
    ...(def?.out ?? []).filter((d) => !node.out.some((p) => p.id === d.id)),
    /* router route sockets are dynamic — derived from params.routes
     * the same way the backend compiler derives them. They render as
     * handles only; wiring one materializes the port via add_edge's
     * backfill, so the serialized doc stays minimal */
    ...(node.ref === "sys:agent:router"
      ? (Array.isArray(node.params.routes)
          ? (node.params.routes as { name?: unknown }[])
              .map((r) =>
                String(r?.name ?? "")
                  .replace(/[^A-Za-z0-9_]/g, "_")
                  .replace(/^_+|_+$/g, "")
              )
              .filter(
                (pid) =>
                  pid &&
                  pid !== "decision" &&
                  !node.out.some((p) => p.id === pid)
              )
              .map((pid, i, arr) =>
                arr.indexOf(pid) === i
                  ? { id: pid, dtype: "any" as const }
                  : null
              )
              .filter((p): p is { id: string; dtype: "any" } => p !== null)
          : [])
      : []),
  ]
  // label is the canvas title; `title` (older agent-written nodes) is
  // the same thing under a different key — read it before falling back
  // to the def, so a catalog node's readable name wins over its ref
  const title =
    node.label ??
    (typeof node.title === "string" && node.title
      ? node.title
      : undefined) ??
    def?.title ??
    node.ref
  const Icon = nodeIcon(def?.icon)
  const lang = nodeLang(node, def?.language)
  const LangIcon = lang ? LANG_BADGE[lang.toLowerCase()]?.Icon ?? Code : null
  // a pack node's card shows handles + description — code/function_name
  // are execution internals, not user knobs
  const paramKeys = Object.keys(node.params)
    .filter((k) => !packNode || (k !== "code" && k !== "function_name"))
    /* a def-declared input socket owns its key — once a knob moves to
     * a port, a stale file param of the same name must not render a
     * textbox. sys:view:* nodes take NO params at all (pure sinks —
     * wired inputs or nothing), so any param on them is stale */
    .filter((k) => !(def?.in ?? []).some((p) => p.id === k))
    /* pack/custom nodes take every input through a socket — values come
     * from sys:data:* nodes, never an inline textbox on the card */
    .filter((k) => !packNode || !node.in.some((p) => p.id === k))
    .filter(() => !node.ref.startsWith("sys:view:"))
    .slice(0, 4)

  /* port rows actually shown — a param-claimed socket and the blueprint
   * map rows mount their handles elsewhere, so they leave no row for a
   * divider to sit against */
  const shownIn = inPorts
    .filter((p) => !paramKeys.includes(p.id))
    .filter(() => node.ref !== "sys:blueprint:runbook")
  const shownOut = outPorts
    // a param row mounts the out handle only when no in-port claimed
    // the key first — keep the row when both directions share the id,
    // or the out side loses its handle entirely
    .filter((p) => !paramKeys.includes(p.id) || inPorts.some((q) => q.id === p.id))
    .filter(() => node.ref !== "sys:blueprint:runbook")

  /* sys:data:<dtype> nodes get a scattered mini-dot header texture
   * tinted by the dtype's port color — the type reads at a glance
   * before the eye reaches the port dot. */
  const dataDtype = node.ref.startsWith("sys:data:")
    ? node.ref.slice("sys:data:".length)
    : null
  /* value carriers — sys:data constants AND the ketcher sketch (its
   * drawn molecule IS the output, exported live into params) — have
   * nothing to run: no Run/Stop affordance on the card. */
  const valueCarrier = dataDtype || node.ref === "sys:chem:ketcher"
  /* viewer node (sys:view:*) — its committed spec rides outputs; the
   * console slot swaps to the component when a spec has landed */
  const viewerSpec = viewerSpecOf(outputs)
  /* a viewer spec that lands AFTER mount still gets its auto-open —
   * unless the user explicitly persisted the console closed
   * (output_open === false) — then their choice wins */
  useEffect(() => {
    if (viewerSpec && !logsOpen && savedOutput !== false)
      void toggleNodeLogs(tabId, id, { persist: false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewerSpec !== null])
  /* outputs only fetch alongside the log tail — so a viewer node that
   * completed while its console was closed can't even *see* its spec to
   * auto-open on it. Open the console on completion (unless the user
   * persisted closed) → tail refresh pulls the outputs → the spec
   * effect above then renders the viewer. */
  useEffect(() => {
    if (isViewer && runState === "completed" && !logsOpen && savedOutput !== false)
      void toggleNodeLogs(tabId, id, { persist: false })
    /* the spatial viewer is a multi-panel grid — a default-sized card
     * leaves it cramped at the console minimum. Grow it once, when the
     * viewer actually opens; any ui the user chose is never stomped. */
    if (node.ref === "sys:view:spatial" && runState === "completed"
        && node.ui.h === undefined)
      useCanvas.getState().apply(tabId, [
        { op: "resize_node", id, ...(node.ui.w ? {} : { w: 880 }), h: 620 },
      ])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runState === "completed"])
  /* the router's `decision` artifact (verdict + confidence + notes +
   * overrides the judge proposed) renders as a card under the log
   * tail — the model's answer, not just its report lines */
  const routerDecision =
    node.ref === "sys:agent:router"
      ? outputs?.find((o) => o.port === "decision")?.value
      : undefined
  const ws = useWorkbench.getState().getTab(tabId)?.ws
  /* viewer nodes stripe the header in the dtype they consume —
   * NGL wears structure-emerald, HiGlass track-fuchsia — unless the def
   * declares its own stripe (Spatial consumes plain `file`, which has
   * no accent). Non-viewer defs stripe by declaration too
   * (Loop=rose, Router=purple) */
  const viewerDtype = node.ref.startsWith("sys:view:")
    ? def?.in[0]?.dtype
    : undefined
  /* custom/script nodes stripe by LANGUAGE (Bio parity — py violet,
   * R amber, sh sky); a custom node without a language still wears
   * the neutral custom stripe so non-system nodes read as a family */
  const langStripe =
    (lang && LANG_STRIPES[lang.toLowerCase()]) ??
    (packNode || node.ref.startsWith("custom:") ? CUSTOM_STRIPE : undefined)
  const stripeTint = dataDtype
    ? `color-mix(in srgb, ${DATA_ACCENTS[dataDtype]?.base ?? dtypeInfo(dataDtype).color} 18%, transparent)`
    : def?.stripe
      ? `${def.stripe}2e`
      : viewerDtype
        ? `color-mix(in srgb, ${DATA_ACCENTS[viewerDtype]?.base ?? dtypeInfo(viewerDtype).color} 18%, transparent)`
        : langStripe
          ? `color-mix(in srgb, ${langStripe} 18%, transparent)`
          : null
  const accent = dataDtype ? DATA_ACCENTS[dataDtype] : undefined
  /* header texture — Appearance → Node pattern; the hook re-renders
   * live when the picker changes it */
  const headerPattern = useNodePattern()

  /* Content-derived minimum size — the node can never shrink below
   * what its rows need. Port/param rows are fixed-height and can't
   * truncate vertically, so an explicit ui.h smaller than content
   * would overflow (and scrollbars on a node look wrong). Measure the
   * natural height by briefly unconstraining the card, then feed it
   * to NodeResizer.minHeight — the gesture itself clamps, and the
   * wrapper's min-height keeps a stale ui.h from ever overflowing.
   * Width truncates gracefully so 180 is a fixed floor there. */
  const cardRef = useRef<HTMLDivElement>(null)
  const [minH, setMinH] = useState(56)
  const fixH = useRef(0)
  useLayoutEffect(() => {
    const el = cardRef.current
    if (!el) return
    const h = el.style.height
    el.style.height = "auto"
    // a pack node's console is the flex-1 region — its LOG content must
    // not feed the natural-height measure (logs scroll; only the user's
    // vertical resize changes it). Clamp to the console minimum so minH
    // tracks title + handles + section header, the truly fixed parts.
    const logEl = logsRef.current
    const savedMaxH = logEl?.style.maxHeight
    // ANY flex-1 output region is excluded from the measure (any node
    // gets one on resize now, not just pack nodes) — otherwise the
    // region's grown height feeds natural, ui.h bumps, it grows more:
    // the runaway self-resize loop.
    if (logEl) logEl.style.maxHeight = `${CONSOLE_MIN_PX}px`
    const viewerEl = viewerRef.current
    const savedViewerMaxH = viewerEl?.style.maxHeight
    if (viewerEl) viewerEl.style.maxHeight = `${VIEWER_MIN_PX}px`
    const natural = Math.ceil(el.getBoundingClientRect().height)
    if (logEl && savedMaxH !== undefined) logEl.style.maxHeight = savedMaxH
    if (viewerEl && savedViewerMaxH !== undefined)
      viewerEl.style.maxHeight = savedViewerMaxH
    el.style.height = h
    if (natural !== minH) setMinH(natural)
    // ui.h is a definite height now — if content outgrew it (param row
    // added, font change), bump the model instead of clipping; the op
    // re-renders us with natural === ui.h and the loop settles.
    // Guard on ui.h being SET: an unset height means the wrapper is
    // auto (content-driven, can't clip), and correcting here would
    // stamp ui.h — a dirty-marking op — on every node at mount.
    // fixH caps re-emission: the node prop refreshes one passive effect
    // later than the store write, so without it this layout effect would
    // re-apply every render until the prop catches up (update-depth loop)
    if (node.ui.h !== undefined && natural <= node.ui.h) fixH.current = 0
    if (
      node.ui.h !== undefined &&
      natural > node.ui.h &&
      natural !== fixH.current
    ) {
      fixH.current = natural
      // resize_node is presence-based — omit w entirely rather than
      // risk writing 0 over an unset/auto width. Applied in a rAF, NOT
      // here: the store write synchronously re-renders the canvas while
      // this node's prop lags a passive effect behind, and React counts
      // each hop as a nested update — the frame boundary breaks that
      // chain; the re-check cancels the op if the model caught up first
      const w = node.ui.w
      const target = natural
      requestAnimationFrame(() => {
        const cur = useCanvas
          .getState()
          .docs[tabId]?.model.nodes.find((n) => n.id === id)
        if (cur && cur.ui.h !== undefined && cur.ui.h < target) {
          useCanvas.getState().apply(tabId, [
            { op: "resize_node", id, ...(w ? { w } : {}), h: target },
          ])
        }
      })
    }
  })

  /* When the height region is hidden (collapsed card, a closed Output,
   * or a sys:data node that never has one — ui.h belongs to the
   * console/viewer), resize is WIDTH-only: p.height would be the auto
   * content height, and committing it would either overwrite the
   * stored console height or stamp dead space below the content —
   * so only w lands. */
  const heightHidden = collapsed || !!dataDtype || !logsOpen
  const commitResize = (
    _e: unknown,
    p: { x: number; y: number; width: number; height: number }
  ) => {
    const ops: GraphOp[] = []
    if (p.x !== node.ui.x || p.y !== node.ui.y)
      ops.push({ op: "move_node", id, x: p.x, y: p.y })
    ops.push(
      heightHidden
        ? { op: "resize_node", id, w: p.width }
        : { op: "resize_node", id, w: p.width, h: p.height }
    )
    useCanvas.getState().apply(tabId, ops)
  }

  /* right-click menu —
   * Focus / View Code / Duplicate / Send to AI / Delete. All actions
   * go through real ops so undo/redo and dirty tracking just work. */
  const rf = useReactFlow()
  const [codeOpen, setCodeOpen] = useState(false)
  const [nbkOpen, setNbkOpen] = useState(false)
  /* inline title rename — commits a set_label op (undoable, serializes
   * to the node's `label` field); empty clears back to the def title.
   * renameCancel swallows the blur-commit on Escape. */
  const [renaming, setRenaming] = useState(false)
  const renameCancel = useRef(false)

  const focusNode = () =>
    void rf.fitView({
      nodes: [{ id }],
      duration: 300,
      padding: 0.4,
      maxZoom: 1.2,
    })
  const duplicateNode = () => {
    const { id: _drop, ui, ...rest } = node
    useCanvas.getState().apply(tabId, [
      {
        op: "add_node",
        node: { ...rest, ui: { ...ui, x: ui.x + 40, y: ui.y + 40 } },
      },
    ])
  }
  /* explode the unwired input sockets into wired sys:data literal
   * nodes — the hidden param form becomes visible, reusable graph.
   * one op batch: a single undo puts the form back.
   * script nodes carry their own truth in params.code: the signature's
   * literal defaults (add_hs=True) never make it into stored port
   * specs, so the conversion asks the backend analyzer for them live.
   * best-effort — a backend hiccup degrades values to spec/zero
   * defaults, it never blocks the conversion itself */
  const convertDefaults = async () => {
    const m = useCanvas.getState().docs[tabId]?.model
    if (!m) return
    let codeDefaults: Record<string, unknown> | undefined
    let docExamples: Record<string, unknown> | undefined
    const code = typeof node.params.code === "string" ? node.params.code : ""
    if (code.trim()) {
      try {
        const fn = typeof node.params.function_name === "string"
          ? node.params.function_name
          : ""
        const a = await api.analyzeNode({
          source_code: code,
          language: (lang ?? "python").toLowerCase(),
          function_name: fn,
        })
        const inputs = a.entry?.inputs ?? []
        const found = Object.fromEntries(
          inputs
            .filter((p) => p.default !== null && p.default !== undefined)
            .map((p) => [p.name, p.default])
        )
        if (Object.keys(found).length) codeDefaults = found
        /* None-sentinel inputs carry no literal default, but authors
         * document examples in the docstring — the live description is
         * fresher than the spec's snapshot, so it outranks it */
        const examples = Object.fromEntries(
          inputs
            .map((p) => [p.name, exampleFromDescription(p.dtype, p.description)] as const)
            .filter((kv): kv is [string, unknown] => kv[1] !== undefined)
        )
        if (Object.keys(examples).length) docExamples = examples
      } catch {
        /* enrichment is optional — proceed with what the specs know */
      }
    }
    const ops = planDefaultNodes(m, id, codeDefaults, docExamples)
    if (ops.length) useCanvas.getState().apply(tabId, ops)
  }
  const deleteNode = () =>
    useCanvas.getState().apply(tabId, [
      { op: "remove_node", id, optional: true },
    ])
  const sendToChat = async () => {
    const chat = useChat.getState()
    try {
      const cid = chat.active ?? (await chat.newChat())
      /* @node("path.runbook#node_id") — the instance mention carries
       * its file so the agent can canvas_read(scope=node) it directly;
       * a bare ref (no #) reads as the palette TYPE instead */
      const tab = useWorkbench.getState().getTab(tabId)
      useChat.getState().appendDraftToken(
        cid,
        tokenFor("node", tab ? `${tab.path}#${id}` : node.ref),
      )
    } catch {
      /* agent backend down — the tray still opens */
    }
    useUi.getState().openItem("chat")
    requestChatFocus()
  }
  /* "Save to custom nodes" — the install pipeline (validate →
   * CustomNodeStore → palette) is the same gate the "make a node"
   * dialog and the agent authoring path use. The entry fn comes from
   * params.function_name, else the analyzer's lone candidate; a
   * script-style node falls back to the language's label convention
   * ('r_script'/'bash_script'). A custom:-origin node re-saves under
   * its own id — the put_many overwrite IS the update path. */
  const saveToCustom = async () => {
    const code = typeof node.params.code === "string" ? node.params.code : ""
    const language = (lang ?? "python").toLowerCase()
    let fn = typeof node.params.function_name === "string"
      ? node.params.function_name
      : ""
    try {
      if (!fn) {
        const a = await api.analyzeNode({ source_code: code, language })
        if (a.functions.length === 1) fn = a.functions[0]
        else if (a.functions.length === 0) {
          if (language === "python") {
            toast.error(
              "no function in the code — wrap the logic in one def first")
            return
          }
          fn = language === "r" ? "r_script" : "bash_script"
        }
        else {
          toast.error(
            `several functions (${a.functions.join(", ")}) — ` +
            "pick one in View code first")
          return
        }
      }
      const node_id = packRef
        ? packRef.slice("custom:".length)
        : slug(title) || slug(fn) || id
      const res = await api.installNodes([{
        node_id,
        title,
        description: typeof node.description === "string"
          ? node.description
          : "",
        function_name: fn,
        language,
        source_code: code,
      }], "canvas")
      if (res.skipped.length || !res.installed) {
        const msgs = res.report?.nodes
          .flatMap((n) => n.issues.map((i) => i.message)) ?? []
        toast.error(msgs[0] ?? "node failed validation")
        return
      }
      const { nodes } = await api.customNodes()
      setCustomNodes(nodes)
      useUi.getState().bumpNodes()
      toast.success(`"${title}" saved to custom nodes`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    // NEITHER layer clips: port handles sit half outside the border
    // (-7px), and NodeResizer controls sit further out — overflow-hidden
    // on the card clipped the port dots' outer half (unclickable +
    // half-rendered). It isn't needed: min-height semantics mean
    // content can't exceed the card, and text truncates horizontally.
    // TooltipProvider lives ON the card (not just the canvas) so mounts
    // outside CanvasEditor — tests, previews — still get Radix context.
    <TooltipProvider delayDuration={300}>
    <div className="relative h-full w-full">
      {/* Invisible resize affordance — the node's own border IS the
       * visual (rounded outline), so the resize "handles" always
       * match whatever shape the card is: no separate handle elements
       * to restyle when corner roundness changes. Controls sit on the
       * border/corners with generous invisible hit areas; cursor
       * feedback (nwse/ns/ew-resize) comes from xyflow. Commit lands
       * as one undoable op batch on gesture end. */}
      {/* No live vertical region → width-only controls: the side edges
       * resize normally, the corners get resizeDirection="horizontal"
       * so a corner grab widens without growing a dead-height region. */}
      {heightHidden ? (
        selected && (
          <>
            <NodeResizeControl
              variant={ResizeControlVariant.Line}
              position={Position.Left}
              minWidth={180}
              minHeight={minH}
              style={{ opacity: 0, borderWidth: 4 }}
              onResizeEnd={commitResize}
            />
            <NodeResizeControl
              variant={ResizeControlVariant.Line}
              position={Position.Right}
              minWidth={180}
              minHeight={minH}
              style={{ opacity: 0, borderWidth: 4 }}
              onResizeEnd={commitResize}
            />
            {(["top-left", "top-right", "bottom-left", "bottom-right"] as const).map(
              (pos) => (
                <NodeResizeControl
                  key={pos}
                  variant={ResizeControlVariant.Handle}
                  position={pos}
                  resizeDirection="horizontal"
                  minWidth={180}
                  minHeight={minH}
                  style={{ opacity: 0, width: 14, height: 14 }}
                  onResizeEnd={commitResize}
                />
              )
            )}
          </>
        )
      ) : (
        <NodeResizer
          isVisible={selected}
          minWidth={180}
          minHeight={minH}
          handleStyle={{ opacity: 0, width: 14, height: 14 }}
          lineStyle={{ opacity: 0, borderWidth: 4 }}
          onResizeEnd={commitResize}
        />
      )}
      {/* no inline width — the card fills the node wrapper (h-full w-full)
       * so it tracks xyflow's live resize during the gesture instead of
       * snapping on drop; the stored ui.w lives on the wrapper's style */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
      <div
        ref={cardRef}
        className={cn(
          "sorcery-node-card relative flex h-full w-full flex-col rounded border bg-card shadow-sm transition-shadow",
          selected ? "border-primary ring-1 ring-primary/40" : "border-foreground/20",
          agent && "border-violet-400/70",
          /* locked: the card itself is the drag handle — nodrag on the
           * root disables it wholesale and text becomes selectable */
          locked && "nodrag select-text"
        )}
        onDoubleClick={(e) => {
          /* don't steal the double-click from inputs/editors inside —
           * word-select in a field shouldn't toggle the lock */
          if (
            (e.target as HTMLElement).closest(
              "input, textarea, select, button, a, [contenteditable='true']"
            )
          )
            return
          e.stopPropagation()
          setLocked((v) => !v)
        }}
        title={
          locked
            ? "Locked — text selectable; double-click to unlock"
            : undefined
        }
      >
      {/* run status floats above the card — queued/running/completed/…
       * plus elapsed. Value carriers never execute, so they never
       * carry a runState worth badging */}
      {runState && !valueCarrier && (
        <NodeStatusPill runState={runState} runTime={runTime} />
      )}
      <div
        title={nodeDesc}
        className={cn(
          "flex items-center gap-1.5 border-b border-border/60 px-2 py-1.5",
          collapsed && "border-b-0"
        )}
        style={stripeTint ? patternFor(headerPattern, stripeTint) : undefined}
      >
        {/* data nodes get a working collapse chevron (Bio's DataTypeNode
         * has one); other nodes have no body worth hiding */}
        {dataDtype && (
          <button
            className="nodrag shrink-0 text-muted-foreground hover:text-foreground"
            onClick={toggleCollapse}
            aria-label={collapsed ? "expand" : "collapse"}
          >
            {collapsed ? (
              <ChevronRight className="h-3 w-3" />
            ) : (
              <ChevronDown className="h-3 w-3" />
            )}
          </button>
        )}
        {/* execution-order badge — the node's position in the runbook's
         * topological schedule (1-based). Absent when the graph can't
         * order (cycle — nothing would run anyway) */}
        {orderNum != null && (
          <span
            className="nodrag shrink-0 rounded bg-muted px-1 font-mono text-[9px] leading-4 text-muted-foreground"
            title={`runs ${orderNum} in graph order`}
          >
            {orderNum}
          </span>
        )}
        <Icon className="h-3 w-3 shrink-0 text-muted-foreground" />
        {renaming ? (
          <input
            className="nodrag min-w-0 flex-1 rounded border border-primary/50 bg-background px-1 text-[11px] font-medium leading-snug outline-none"
            defaultValue={node.label ?? ""}
            placeholder={def?.title ?? node.ref}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            aria-label={`rename ${title}`}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
              else if (e.key === "Escape") {
                renameCancel.current = true
                e.currentTarget.blur()
              }
            }}
            onBlur={(e) => {
              if (!renameCancel.current) {
                const v = e.currentTarget.value.trim()
                if (v !== (node.label ?? ""))
                  useCanvas
                    .getState()
                    .apply(tabId, [{ op: "set_label", id, label: v }])
              }
              renameCancel.current = false
              setRenaming(false)
            }}
          />
        ) : (
          <span
            className="min-w-0 flex-1 text-[11px] font-medium leading-snug line-clamp-2"
            title={node.label ? `${node.ref} — double-click to rename` : "double-click to rename"}
            onDoubleClick={(e) => {
              e.stopPropagation()
              if (!locked) setRenaming(true)
            }}
          >
            {title}
          </span>
        )}
        {/* lock indicator + one-click release — the card can't be
         * dragged while locked, so the toggle must not depend on drag */}
        {locked && (
          <button
            className="nodrag shrink-0 rounded p-0.5 text-blue-500 transition-colors hover:bg-accent"
            title="Locked — text selectable; click to unlock"
            aria-label="unlock node"
            onClick={(e) => {
              e.stopPropagation()
              setLocked(false)
            }}
          >
            <Lock className="h-3 w-3" />
          </button>
        )}
        {/* log console toggle — every EXECUTING node gets its stdout;
         * sys:data nodes are user-created constants (the user knows
         * what they typed) — no run button, no console. Pack nodes get
         * the collapsible Output section under the body instead. */}
        {!dataDtype && !packNode && (
          <button
            className={cn(
              "nodrag shrink-0 rounded p-0.5 transition-colors hover:bg-accent hover:text-foreground",
              logsOpen ? "text-foreground" : "text-muted-foreground/60"
            )}
            title={logsOpen ? "Hide output" : "Show output"}
            aria-label={`toggle logs ${title}`}
            onClick={(e) => {
              e.stopPropagation()
              void toggleNodeLogs(tabId, id)
            }}
          >
            <Terminal className="h-3 w-3" />
          </button>
        )}
        {agent && (
          <Sparkles
            className="h-3 w-3 shrink-0 text-violet-400"
            aria-label="edited by agent"
          />
        )}
        {/* data nodes badge the dtype pill in accent colors; others the
         * kind chip */}
        {accent ? (
          <span
            className="shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] font-medium"
            style={{
              borderColor: `${accent.base}59`,
              backgroundColor: `${accent.base}1f`,
              color: accent.text,
            }}
          >
            {dtypeInfo(dataDtype!).label}
          </span>
        ) : lang ? (
          <span
            className="flex shrink-0 items-center gap-0.5 rounded bg-muted px-1 py-0.5 text-[9px] font-medium uppercase tracking-wide text-muted-foreground"
            title={`${lang} script`}
          >
            {LangIcon && <LangIcon className="h-2.5 w-2.5" />}
            {LANG_BADGE[lang.toLowerCase()]?.label ?? lang}
          </span>
        ) : node.ref === "sys:blueprint:runbook" ? (
          /* blueprint card — a subgraph runner, not a plain tool:
           * pill-shaped like the run-status badges so it reads as an
           * identity, not a property */
          <span className="shrink-0 rounded-full border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-primary">
            blueprint
          </span>
        ) : (
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
            {node.kind}
          </span>
        )}
      </div>

      {/* merged body: port rows + param rows in one section, spread to
       * fill the node's height when resized taller; collapse hides it
       * (data nodes only) */}
      {collapsed ? (
        /* compact summary — `Value: <v>` keeps the current value legible
         * while collapsed; the out-port handle stays mounted so edges
         * keep working */
        <div className="relative flex items-center gap-1.5 px-2 py-1.5">
          {outPorts[0] && (
            <Handle
              type="source"
              position={Position.Right}
              id={outPorts[0].id}
              className={portHandleCls("out")}
              style={{ background: dtypeInfo(outPorts[0].dtype).color }}
            />
          )}
          <span className="shrink-0 text-[10px] text-muted-foreground">
            Value:
          </span>
          {(() => {
            const v = paramKeys.length ? node.params[paramKeys[0]] : undefined
            if (typeof v === "boolean")
              return (
                <span
                  className="rounded-full border px-1.5 text-[10px] font-medium"
                  style={{
                    borderColor: `${accent?.base}59`,
                    backgroundColor: `${accent?.base}1f`,
                    color: accent?.text,
                  }}
                >
                  {String(v)}
                </span>
              )
            return (
              <span className="min-w-0 truncate font-mono text-[10px]">
                {typeof v === "string" ? `"${v}"` : JSON.stringify(v)}
              </span>
            )
          })()}
        </div>
      ) : (
      <div
        className={cn(
          "flex flex-col py-1",
          // pack node: the middle (handles + description) is ALWAYS
          // content-height — the console owns every extra pixel of
          // card height, open or closed. Collapsing Output must not
          // stretch the handles section.
          // executing nodes: same rule — the body is content-height so
          // a resized card's spare pixels land in the output region
          // (console/viewer), never spread across the port rows.
          !dataDtype ? "flex-none" : "flex-1",
          // data nodes: the body is a form, not port rows — top-align
          // it. justify-evenly would sandwich a resized card's spare
          // height above AND below the fields (the Track/Structure
          // gap bug); flex-none keeps the section content-height too.
          dataDtype ? "flex-none justify-start" : "justify-evenly"
        )}
      >
        {/* node docs surface — every def that ships a description
         * shows it on the card (pack nodes rely on it, system defs
         * like Loop/Router explain their body). sys:data nodes skip:
         * a constant doesn't need a caption. */}
        {!dataDtype && nodeDesc && (
          /* NO bottom padding — webkit line-clamp hides overflow at the
           * padding edge, so a sliver of the would-be third line bleeds
           * into pb space and reads as a stray text edge under the
           * ellipsis. Top padding only; the rows below own the gap. */
          <div className="px-2 pt-1 text-[10px] leading-3.5 text-muted-foreground/80 line-clamp-2">
            {nodeDesc}
          </div>
        )}
        {/* tags — small bordered pills between the description and the
         * port rows. A flat text row read as a third description line;
         * the border+solid bg makes the chips read as metadata */}
        {!dataDtype && def?.tags && def.tags.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1 px-2 pb-1.5 pt-2">
            {def.tags.map((t) => (
              <span
                key={t}
                className="rounded border border-border/60 bg-muted px-1.5 py-px text-[9px] font-medium leading-3 text-muted-foreground"
              >
                {t}
              </span>
            ))}
          </div>
        )}
        {/* port section dividers — meta block ↔ inputs, inputs ↔
         * outputs; the same line weight the header uses. The top one
         * only renders when a desc/tags row is above it — a bare port
         * list already sits under the header's own border-b. */}
        {!dataDtype &&
          (nodeDesc || (def?.tags && def.tags.length > 0)) &&
          shownIn.length + shownOut.length > 0 && (
            <div className="my-1 border-t border-border/60" />
          )}
        {/* a port whose id a param row claims (sys:data's `value`) skips
         * its own row — the param row mounts the handle instead, so the
         * node shows `name | dtype | editor` once, still connectable */}
        {shownIn.map((p) => (
          <PortRow
            key={`in-${p.id}`}
            port={p}
            dir="in"
            plugged={showPlug && plugsIn.has(p.id)}
            onTogglePlug={showPlug ? () => togglePlug("in", p.id) : undefined}
          />
        ))}
        {shownIn.length > 0 && shownOut.length > 0 && (
          <div className="my-1 border-t border-border/60" />
        )}
        {shownOut.map((p) => (
          <PortRow
            key={`out-${p.id}`}
            port={p}
            dir="out"
            plugged={showPlug && plugsOut.has(p.id)}
            onTogglePlug={showPlug ? () => togglePlug("out", p.id) : undefined}
          />
        ))}
        {node.ref === "sys:blueprint:gate" ? (
          <GateFields tabId={tabId} nodeId={id} params={node.params} />
        ) : node.ref === "sys:blueprint:notebook" ? (
          <NotebookFields
            tabId={tabId}
            nodeId={id}
            params={node.params}
            outPort={outPorts.find((p) => p.id === "path")}
          />
        ) : node.ref === "sys:chem:ketcher" ? (
          <KetcherFields
            tabId={tabId}
            nodeId={id}
            params={node.params}
            outPort={outPorts.find((p) => p.id === "value")}
          />
        ) : node.ref === "sys:agent:router" ? (
          <RouterFields tabId={tabId} nodeId={id} params={node.params} />
        ) : node.ref === "sys:blueprint:runbook" ? (
          <BlueprintFields
            tabId={tabId}
            nodeId={id}
            params={node.params}
            inPorts={inPorts}
            outPorts={outPorts}
          />
        ) : (
        paramKeys.map((k) => {
          const inPort = inPorts.find((p) => p.id === k)
          const outPort = outPorts.find((p) => p.id === k)
          const port = inPort ?? outPort
          // Structure/Track data nodes edit their spec field-by-field
          // (Bio's DataTypeNode layout) — not as one JSON blob
          if (
            k === "value" &&
            (dataDtype === "structure" || dataDtype === "track")
          )
            return (
              <SpecFields
                key={`param-${k}`}
                tabId={tabId}
                nodeId={id}
                dtype={dataDtype}
                value={node.params[k]}
                port={outPort}
              />
            )
          // a value-carrier's `value` param can be plugged as a
          // blueprint INPUT — plugs_in:[value] surfaces it on the
          // blueprint card so an outer wire overrides the constant
          const isLiteralValue =
            k === "value" && (dataDtype || node.ref === "sys:chem:ketcher")
          return (
            <ParamRow
              key={`param-${k}`}
              tabId={tabId}
              nodeId={id}
              k={k}
              v={node.params[k]}
              dtype={paramDtype(node, k, node.params[k])}
              port={port}
              dir={inPort ? "in" : outPort ? "out" : undefined}
              plugIn={showPlug && isLiteralValue ? plugsIn.has("value") : undefined}
              onTogglePlugIn={
                showPlug && isLiteralValue
                  ? () => togglePlug("in", "value")
                  : undefined
              }
            />
          )
        })
        )}
        {inPorts.length === 0 &&
          outPorts.length === 0 &&
          paramKeys.length === 0 && (
            <div className="px-2 py-0.5 text-[10px] text-muted-foreground/60">
              no ports
            </div>
          )}
      </div>
      )}

      {/* every EXECUTING node: the run affordance is a full-width
       * button under the output handles — the title row stays pure
       * identity. value carriers (sys:data constants, the ketcher
       * sketch) are variables typed/drawn by the user, nothing to run.
       * While the node's run row is live it flips to a Stop that
       * cancels the run server-side (same POST /runs/{id}/stop the
       * toolbar uses) */}
      {!valueCarrier && (
        <div className="px-2 pb-2">
            <button
              className={cn(
                "nodrag flex w-full items-center justify-center gap-1.5 rounded border py-1 text-[10px] font-medium transition-colors",
                running
                  ? "border-destructive/40 text-destructive hover:bg-destructive/10"
                  : "border-border/60 text-muted-foreground/80 hover:bg-accent hover:text-foreground"
              )}
              title={
                running
                  ? "Stop this node's run"
                  : "Run this node (upstream inputs reuse the last run of this graph)"
              }
              aria-label={running ? `stop ${title}` : `run ${title}`}
              data-track={running ? "node-stop" : "node-run"}
              onClick={(e) => {
                e.stopPropagation()
                if (running) void stopNodeRunById(tabId)
                else void castNodeById(tabId, id)
              }}
            >
              {running ? (
                <>
                  <Square className="h-3 w-3 fill-current" />
                  Stop
                </>
              ) : (
                <>
                  <Play className="h-3 w-3" />
                  Run
                </>
              )}
            </button>
          </div>
      )}

      {/* pack nodes: collapsible Output section —
       * chevron + Terminal + label + line
       * count; the dark console below is the node's stdout display */}
      {packNode && !collapsed && (
        <button
          className="nodrag flex w-full items-center gap-1.5 border-t border-border/60 px-2 py-1 text-left text-[10px] font-medium text-muted-foreground transition-colors hover:bg-muted/50"
          title={logsOpen ? "Hide output" : "Show output"}
          aria-label={`toggle logs ${title}`}
          onClick={(e) => {
            e.stopPropagation()
            void toggleNodeLogs(tabId, id)
          }}
        >
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 transition-transform",
              logsOpen && "rotate-90"
            )}
          />
          <Terminal className="h-3 w-3 shrink-0" />
          <span>Output</span>
          {running ? (
            <Loader2 className="ml-auto h-3 w-3 animate-spin text-primary" />
          ) : logs && logs.length > 0 ? (
            <span className="ml-auto rounded bg-muted px-1 font-mono text-[9px] text-muted-foreground">
              {logs.length}
            </span>
          ) : null}
        </button>
      )}
      {/* log console — stdout tail of this node's latest run; themed
       * muted surface (follows light/dark), follows the tail. This is the
       * node's OUTPUT display, Jupyter-style: what the node printed is
       * what you see. sys:data nodes never get one — the value is the
       * constant the user typed. */}
      {logsOpen && !collapsed && !dataDtype && viewerSpec && (
        /* viewer nodes: the committed scene spec IS the output — the
         * console slot renders the component, not a log tail. nodrag/
         * nowheel keep pan/zoom inside the viewer, off the canvas. */
        <div
          ref={viewerRef}
          data-slot="node-viewer"
          className="nodrag nowheel relative min-h-80 flex-1 overflow-hidden border-t border-border/60 bg-background"
        >
          {/* out of flow: the stage fills whatever box the card gives
           * this region and can never size it (a percent height on an
           * auto-height flex child = content-sized → runaway growth) */}
          <div className="absolute inset-0">
            <ViewerOutput outputs={outputs} ws={ws} viewerId={`${tabId}:${id}`} />
          </div>
        </div>
      )}
      {logsOpen && !collapsed && !dataDtype && !viewerSpec && (
        <div
          ref={logsRef}
          data-slot="node-console"
          className={cn(
            "nodrag nowheel overflow-y-auto border-t border-border/60 bg-muted/40 px-2 py-1 font-mono text-[10px] leading-snug text-foreground",
            // the console IS the resizable region — flex-1 once the
            // card has an explicit height (vertical resize → the output
            // grows/shrinks; the handles above never move). Before any
            // resize the card is auto-height: cap the console so a long
            // log doesn't balloon the node.
            node.ui.h !== undefined
              ? "min-h-12 flex-1"
              : packNode
                ? "max-h-40"
                : "max-h-28"
          )}
        >
          {!logs || logs.length === 0 ? (
            nodeError ? (
              <span className="whitespace-pre-wrap break-all text-destructive">
                {nodeError}
              </span>
            ) : (
              <span className="text-muted-foreground">no output yet</span>
            )
          ) : (
            <>
              {logs.map((l, i) => <LogLine key={i} line={l} />)}
              {/* a node that logs AND dies (router verdict rejection,
               * late dispatch failure) still needs its headline —
               * pinning it after the tail keeps the why adjacent to
               * the what */}
              {nodeError && (
                <span className="whitespace-pre-wrap break-all text-destructive">
                  {nodeError}
                </span>
              )}
            </>
          )}
          <ImageOutputs outputs={outputs} />
          <TableOutputs outputs={outputs} />
          <RouterDecision value={routerDecision} />
        </div>
      )}
      </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56">
          <ContextMenuItem onSelect={focusNode}>
            <Crosshair className="mr-2 h-3.5 w-3.5" />
            Focus
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => setCodeOpen(true)}>
            <Code className="mr-2 h-3.5 w-3.5" />
            View code
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => setRenaming(true)}>
            <Pencil className="mr-2 h-3.5 w-3.5" />
            Rename
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={duplicateNode}>
            <Copy className="mr-2 h-3.5 w-3.5" />
            Duplicate
          </ContextMenuItem>
          {(() => {
            const m = useCanvas.getState().docs[tabId]?.model
            if (!m || !convertibleInputs(m, node).length) return null
            return (
              <ContextMenuItem onSelect={() => void convertDefaults()}>
                <Cable className="mr-2 h-3.5 w-3.5" />
                Convert defaults to nodes
              </ContextMenuItem>
            )
          })()}
          <ContextMenuItem onSelect={() => setNbkOpen(true)}>
            <NotebookPen className="mr-2 h-3.5 w-3.5" />
            Copy to notebook
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void sendToChat()}>
            <Sparkles className="mr-2 h-3.5 w-3.5" />
            Send to AI
          </ContextMenuItem>
          {typeof node.params.code === "string" &&
            !!node.params.code.trim() && (
              <ContextMenuItem onSelect={() => void saveToCustom()}>
                <Puzzle className="mr-2 h-3.5 w-3.5" />
                {packRef ? "Update custom node" : "Save to custom nodes"}
              </ContextMenuItem>
            )}
          <ContextMenuItem onSelect={() => setLocked((v) => !v)}>
            {locked ? (
              <Unlock className="mr-2 h-3.5 w-3.5" />
            ) : (
              <Lock className="mr-2 h-3.5 w-3.5" />
            )}
            {locked ? "Unlock" : "Lock (select text)"}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            onSelect={deleteNode}
            className="text-destructive focus:text-destructive"
          >
            <Trash2 className="mr-2 h-3.5 w-3.5" />
            Delete
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <SendToNotebookDialog
        open={nbkOpen}
        onOpenChange={setNbkOpen}
        ws={ws}
        runbookPath={useWorkbench.getState().getTab(tabId)?.path}
        nodeId={id}
        title={title}
        outputs={outputs}
        logs={logs}
        viewerId={`${tabId}:${id}`}
      />
      <NodeCodeDialog
        open={codeOpen}
        onOpenChange={setCodeOpen}
        node={node}
        title={title}
        def={def}
      />
    </div>
    </TooltipProvider>
  )
})

