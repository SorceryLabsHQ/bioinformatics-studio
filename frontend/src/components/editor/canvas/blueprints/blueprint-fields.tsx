/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The Blueprint node's designed body — a .runbook typeahead plus the
 * two-sided custom map:
 *   inputs  — the sub-graph's detected interface; each slot picks how
 *             it's fed: `socket` (a real handle on the card) / `const`
 *             (baked value) / `tag` (a canvas node, edge materializes
 *             at dispatch)
 *   outputs — which internal node.port surfaces as an out-socket;
 *             rows rename/delete/add freely
 * Mapped sockets are REAL ports — a sync effect rewrites node.in /
 * node.out via set_ports whenever the maps change, so edges, undo and
 * serialize all see them. The interface itself serializes in `iface`
 * so a reopened file renders the same map without re-inspecting.
 *
 * DUMMY DATA ONLY — inspectDummy() fabricates the interface; the real
 * version calls the backend parser for params.path. */

import { useEffect, useRef, useState } from "react"
import { Handle, Position, useUpdateNodeInternals } from "@xyflow/react"
import { FileCode2, Plus, RefreshCw, X } from "lucide-react"
import { api } from "@/lib/api"
import { useCanvas } from "../store"
import { useWorkbench } from "@/lib/workbench"
import { nodeDef } from "../model/registry"
import { dtypeInfo } from "../model/dtypes"
import { portHandleCls } from "../port-handle"
import { cn } from "@/lib/utils"
import { RepeatFields } from "./repeat-fields"
import { loopOf } from "../model/loop"
import type { PortSpec } from "../model/types"

const chipCls =
  "nodrag h-5 rounded-md border border-border/60 bg-muted/40 px-1.5 text-[10px] outline-none focus:border-primary/60"

/* ── the inspected interface of a picked .runbook — EMPTY until the
 * backend inspector lands; params.iface holds whatever it returned.
 * slot ids are "internalNode.port" — the card's socket id is the slot
 * itself, so the map needs no id translation */
interface IfaceInput {
  slot: string
  node: string
  title: string
  port: string
  dtype: string
  required: boolean
  plugged?: boolean
  /** a value-carrier's `value` param surfaced as a pseudo-input —
   *  always feedable, shows without a plug mark */
  literal?: boolean
}
interface IfaceOut {
  node: string
  title: string
  port: string
  dtype: string
  plugged?: boolean
}
interface Iface {
  inputs: IfaceInput[]
  outs: IfaceOut[]
}

/* ── param shapes ───────────────────────────────────────────────── */
type OutMap = { name: string; node: string; port: string }[]
/* THE card inputs — nothing auto-surfaces; every row is user-added.
 * Each declares how it's fed (socket edge / const literal / tag from
 * a canvas node) + which INTERNAL input slot it feeds ({node, port}
 * into the sub-graph — options come from the detected iface) */
type ExtraIn = {
  name: string
  node: string
  port: string
  kind?: "socket" | "const" | "tag"
  value?: unknown
  /** kind==="tag" — the canvas node whose tagged output feeds it */
  tag?: string
}

function ifaceOf(v: unknown): Iface {
  if (!v || typeof v !== "object") return { inputs: [], outs: [] }
  const i = v as Partial<Iface>
  return {
    inputs: Array.isArray(i.inputs) ? (i.inputs as IfaceInput[]) : [],
    outs: Array.isArray(i.outs) ? (i.outs as IfaceOut[]) : [],
  }
}

function outDtype(iface: Iface, node: string, port: string): string {
  return (
    iface.outs.find((o) => o.node === node && o.port === port)?.dtype ?? "any"
  )
}

export function BlueprintFields({
  tabId,
  nodeId,
  params,
  inPorts,
  outPorts,
}: {
  tabId: string
  nodeId: string
  params: Record<string, unknown>
  /** the node's serialized ports — the sync effect diffs them against
   *  what the maps imply */
  inPorts: PortSpec[]
  outPorts: PortSpec[]
}) {
  const apply = useCanvas((s) => s.apply)
  const ws = useWorkbench.getState().getTab(tabId)?.ws
  const updateInternals = useUpdateNodeInternals()
  /* local draft so keystrokes filter live; the param commits on pick
   * or blur — same commit-on-blur rule as every ParamField */
  const [text, setText] = useState(String(params.path ?? ""))
  const [open, setOpen] = useState(false)
  const [results, setResults] = useState<{ path: string; name: string }[]>([])
  const [hi, setHi] = useState(0)
  /* the interface is a snapshot — the runbook can gain plugs after
   * the card picked it, so a refresh re-runs the inspector on demand */
  const [refreshing, setRefreshing] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)

  const iface = ifaceOf(params.iface)
  const extraIns = (Array.isArray(params.extra_inputs)
    ? params.extra_inputs
    : []) as ExtraIn[]
  const outputMap = (Array.isArray(params.output_map)
    ? params.output_map
    : []) as OutMap



  /* port sync — the maps are the source of truth; sockets converge to
   * them. in-sockets = slots mapped "socket" + custom extra_inputs;
   * out-sockets = one per output_map name —
   * repeat mode collects each mapped out across iterations instead
   * of adding its own plugs. Diffed by id+dtype so the effect is a
   * no-op once
   * converged (no render loop). */
  useEffect(() => {
    const wantIn: PortSpec[] = extraIns
      .filter((e) => (e.kind ?? "socket") === "socket")
      .map((e) => ({
        id: e.name,
        /* the internal slot's dtype when bound; unbound customs are
         * any-typed until the inspector knows the slot */
        dtype:
          iface.inputs.find((i) => i.node === e.node && i.port === e.port)
            ?.dtype ?? "any",
      }))
    const wantOut: PortSpec[] = [
      ...outputMap.map((o) => ({
        id: o.name,
        dtype: outDtype(iface, o.node, o.port),
      })),
      /* the result pool — `loop.keep` top-N rows ranked by score
       * (stage chaining: a refine blueprint wires `best` into its
       * `seeds`). Only exists while keep > 0 */
      ...(loopOf(params.loop).keep > 0
        ? [{ id: "best", dtype: "list" }]
        : []),
    ]
    const sig = (ps: PortSpec[]) =>
      JSON.stringify(ps.map((p) => [p.id, p.dtype, !!p.required]))
    const ops = []
    if (sig(inPorts) !== sig(wantIn))
      ops.push({ op: "set_ports" as const, id: nodeId, dir: "in" as const, ports: wantIn })
    if (sig(outPorts) !== sig(wantOut))
      ops.push({ op: "set_ports" as const, id: nodeId, dir: "out" as const, ports: wantOut })
    if (ops.length) {
      apply(tabId, ops)
      const t = setTimeout(() => updateInternals(nodeId), 50)
      return () => clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    JSON.stringify(params.extra_inputs),
    JSON.stringify(params.output_map),
    JSON.stringify(params.iface),
    JSON.stringify(params.loop),
    JSON.stringify(params.ai),
    JSON.stringify(inPorts),
    JSON.stringify(outPorts),
  ])

  /* debounced workspace search — an empty query lists every runbook
   * and blueprint (the two share a format), a typed query narrows it */
  useEffect(() => {
    if (!open || !ws) return
    const t = setTimeout(() => {
      api
        .searchFiles(ws, text || "", 60)
        .then((rs) =>
          setResults(
            rs.filter(
              (r) =>
                r.path.endsWith(".runbook") || r.path.endsWith(".blueprint")
            )
          )
        )
        .catch(() => setResults([]))
    }, 150)
    return () => clearTimeout(t)
  }, [text, open, ws])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as HTMLElement)) setOpen(false)
    }
    document.addEventListener("mousedown", onDown)
    return () => document.removeEventListener("mousedown", onDown)
  }, [open])

  const set = (k: string, v: unknown) =>
    apply(tabId, [{ op: "set_param", id: nodeId, key: k, value: v }])
  const setEx = (i: number, patch: Partial<ExtraIn>) =>
    set(
      "extra_inputs",
      extraIns.map((x, j) => (j === i ? { ...x, ...patch } : x))
    )
  const setOut = (i: number, patch: Partial<OutMap[number]>) =>
    set(
      "output_map",
      outputMap.map((o, j) => (j === i ? { ...o, ...patch } : o))
    )

  /* probe the backend inspector for this runbook's interface — the
   * map columns populate from whatever it returns; a tolerated
   * compile problem (uninstalled custom defs, stale refs) still
   * yields the declared ports but shows the warning so an empty
   * slot list isn't mistaken for "no plugs enabled" */
  const [ifaceErr, setIfaceErr] = useState<string | null>(null)
  const inspect = (path: string) => {
    if (!ws || !path) return Promise.resolve(null)
    return api
      .orchInspect(ws, path)
      .then((r) => {
        setIfaceErr(
          r.errors?.length ? r.errors.slice(0, 3).join(" · ") : null
        )
        apply(tabId, [
          {
            op: "set_param",
            id: nodeId,
            key: "iface",
            value: { inputs: r.inputs, outs: r.outs },
          },
        ])
        return r
      })
      .catch((e) => {
        setIfaceErr(
          e instanceof Error ? e.message : "inspect failed"
        )
        return null
      })
  }

  /* a pick resets the maps (the interface for the NEW file is
   * unknown) then probes the inspector to fill it back in */
  const pick = (path: string) => {
    apply(tabId, [
      { op: "set_param", id: nodeId, key: "path", value: path },
      { op: "set_param", id: nodeId, key: "iface", value: { inputs: [], outs: [] } },
      { op: "set_param", id: nodeId, key: "input_map", value: {} },
      { op: "set_param", id: nodeId, key: "output_map", value: [] },
      { op: "set_param", id: nodeId, key: "extra_inputs", value: [] },
      { op: "set_param", id: nodeId, key: "hidden_inputs", value: [] },
    ])
    setText(path)
    setOpen(false)
    inspect(path)
  }
  const commit = (path: string) => {
    apply(tabId, [{ op: "set_param", id: nodeId, key: "path", value: path }])
    inspect(path)
  }

  /* auto-inspect — fire when the snapshot is empty (never probed) or
   * predates `plugged` (old shape: no flag on any entry). Once on
   * mount — steady-state iface is a snapshot by design */
  useEffect(() => {
    const path = typeof params.path === "string" ? params.path : ""
    const stale =
      (iface.inputs.length === 0 && iface.outs.length === 0) ||
      iface.inputs.some((i) => !("plugged" in i)) ||
      iface.outs.some((o) => !("plugged" in o))
    if (path && stale) inspect(path)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* canvas nodes for `tag` input mappings */
  const nodes = useCanvas((s) => s.docs[tabId]?.model.nodes)
  const taggable = (nodes ?? [])
    .filter((n) => n.id !== nodeId)
    .map((n) => ({
      id: n.id,
      title: n.label ?? nodeDef(n.ref)?.title ?? n.ref,
    }))

  return (
    <div className="relative flex flex-col py-0.5">
      {/* blueprint picker — typeahead over workspace .runbook files */}
      <div className="flex items-center gap-1.5 px-2 py-0.5">
        <span className="w-12 shrink-0 text-[10px] text-muted-foreground">
          blueprint
        </span>
        <div ref={boxRef} className="relative min-w-0 flex-1">
          <input
            className={cn(`${chipCls} w-full font-mono`)}
            value={text}
            placeholder="pipeline.runbook — type to search"
            title="the .runbook this node runs as a step"
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setText(e.target.value)
              setOpen(true)
              setHi(0)
            }}
            onBlur={() => {
              if (text !== String(params.path ?? "")) commit(text)
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault()
                setHi((h) => Math.min(h + 1, results.length - 1))
              } else if (e.key === "ArrowUp") {
                e.preventDefault()
                setHi((h) => Math.max(h - 1, 0))
              } else if (e.key === "Enter") {
                e.preventDefault()
                if (results[hi]) pick(results[hi].path)
                else e.currentTarget.blur()
              } else if (e.key === "Escape") {
                setOpen(false)
              }
            }}
          />
          {open && (
            <div className="nodrag absolute inset-x-0 top-6 z-50 max-h-40 overflow-y-auto rounded-md border border-border bg-popover shadow-md">
              {results.map((r, i) => (
                <button
                  key={r.path}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    pick(r.path)
                  }}
                  onMouseEnter={() => setHi(i)}
                  className={cn(
                    "flex w-full items-center gap-1.5 px-2 py-1 text-left text-[10px]",
                    i === hi && "bg-accent"
                  )}
                >
                  <FileCode2 className="h-3 w-3 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono">
                    {r.path}
                  </span>
                </button>
              ))}
              {results.length === 0 && (
                <div className="px-2 py-1.5 text-[9px] text-muted-foreground/70">
                  no .runbook files match
                </div>
              )}
            </div>
          )}
        </div>
        {/* re-probe the runbook's interface — plugs enabled in the
         * .runbook after the card was added only surface on refresh;
         * input/output maps are kept, new slots just appear */}
        <button
          className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
          title="refresh — re-read the runbook's inputs/outputs"
          disabled={refreshing || !String(params.path ?? "")}
          onClick={() => {
            setRefreshing(true)
            void inspect(String(params.path ?? "")).finally(() =>
              setRefreshing(false)
            )
          }}
        >
          <RefreshCw
            className={cn("h-3 w-3", refreshing && "animate-spin")}
          />
        </button>
      </div>

      {/* inspect warnings — a tolerated compile problem (missing
       * custom defs…) still yields the declared ports, but without
       * this line an empty slot list looks like "no plugs enabled" */}
      {ifaceErr && (
        <div
          className="truncate px-2 pb-0.5 font-mono text-[9px] text-amber-600 dark:text-amber-400"
          title={ifaceErr}
        >
          inspect: {ifaceErr}
        </div>
      )}

      {/* the two-sided map — inputs section first (dots on the left
       * edge), outputs after it (dots on the right edge). Rows are
       * paddingless-relative so handle dots land on the card border
       * like normal ports. */}
      {/* the map sections open whenever a blueprint is attached —
       * before inspection returns, the columns hold just their + add
       * buttons (extra_inputs/output_map work without an iface) */}
      {(params.path || extraIns.length > 0 || outputMap.length > 0) && (
        <div className="flex flex-col pt-1">
          {/* ── inputs section ────────────────────────────────── */}
          <div className="flex min-w-0 flex-col">
            <div className="px-2 text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              Inputs
            </div>
            {/* custom inputs — THE card inputs; nothing auto-surfaces.
             * name = the socket id, kind = feed mode, the slot select
             * picks which internal input it feeds; const/tag open an
             * inline field under the row */}
            {extraIns.map((ex, i) => {
              const kind = ex.kind ?? "socket"
              const target = ex.node && ex.port ? `${ex.node}.${ex.port}` : ""
              return (
                <div key={i} className="relative py-0.5 pl-2 pr-0.5">
                  {kind === "socket" && (
                    <Handle
                      type="target"
                      position={Position.Left}
                      id={ex.name}
                      className={portHandleCls("in")}
                      style={{
                        background: dtypeInfo(
                          iface.inputs.find(
                            (s) => s.node === ex.node && s.port === ex.port
                          )?.dtype ?? "any"
                        ).color,
                      }}
                    />
                  )}
                  <div className="flex items-center gap-1">
                    <input
                      className={`${chipCls} w-14 shrink-0 font-mono`}
                      defaultValue={ex.name}
                      title="this input's name — its socket id on the card"
                      onBlur={(e) => {
                        const name = e.target.value.trim()
                        if (!name || name === ex.name) return
                        setEx(i, { name })
                      }}
                      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                    />
                    <select
                      className={`${chipCls} w-14 shrink-0 cursor-pointer bg-background`}
                      value={kind}
                      title="how this input is fed"
                      onChange={(e) =>
                        setEx(i, {
                          kind: e.target.value as ExtraIn["kind"],
                        })
                      }
                    >
                      <option value="socket">sock</option>
                      <option value="const">const</option>
                      <option value="tag">tag</option>
                    </select>
                    {/* which internal input slot this feeds — options
                     * come from the detected iface */}
                    <select
                      className={cn(
                        `${chipCls} w-28 shrink-0 cursor-pointer bg-background`,
                        !ex.node && "text-muted-foreground"
                      )}
                      value={target}
                      title="which input inside the runbook this feeds"
                      onChange={(e) => {
                        const dot = e.target.value.indexOf(".")
                        setEx(i, {
                          node: e.target.value.slice(0, dot),
                          port: e.target.value.slice(dot + 1),
                        })
                      }}
                    >
                      <option value="">→ slot</option>
                      {/* plug-gated options — a real port slot is
                       * pickable only when the body marked it
                       * (plugs_in); value-carrier `value` literals
                       * show by default since they're the natural
                       * per-run knobs; a stale current target stays
                       * selectable so the row never blanks out */}
                      {iface.inputs
                        .filter(
                          (c) =>
                            c.plugged ||
                            c.literal ||
                            `${c.node}.${c.port}` === target
                        )
                        .map((c) => (
                          <option
                            key={c.slot}
                            value={`${c.node}.${c.port}`}
                          >
                            {c.title}·{c.port}
                          </option>
                        ))}
                    </select>
                    <button
                      className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                      title="remove input"
                      onClick={() =>
                        set("extra_inputs", extraIns.filter((_, j) => j !== i))
                      }
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  {kind === "const" && (
                    <input
                      className={`${chipCls} mt-0.5 w-full font-mono`}
                      defaultValue={String(ex.value ?? "")}
                      placeholder="value"
                      onBlur={(e) => setEx(i, { value: e.target.value })}
                      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                    />
                  )}
                  {kind === "tag" && (
                    <select
                      className={cn(
                        `${chipCls} mt-0.5 w-full cursor-pointer bg-background`,
                        !ex.tag && "text-muted-foreground"
                      )}
                      value={ex.tag ?? ""}
                      onChange={(e) =>
                        setEx(i, { tag: e.target.value || undefined })
                      }
                    >
                      <option value="">← node</option>
                      {taggable.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.title}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )
            })}
            <button
              className="nodrag mx-2 mb-1 flex h-5 items-center gap-1 self-start rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              onClick={() =>
                /* re-inspect first — plug marks made inside the body
                 * after the last probe surface as fresh options */
                inspect(String(params.path ?? "")).then((r) => {
                  const src = r?.inputs ?? iface.inputs
                  set("extra_inputs", [
                    ...extraIns,
                    {
                      name: `in_${extraIns.length + 1}`,
                      node: src[0]?.node ?? "",
                      port: src[0]?.port ?? "",
                      kind: "socket",
                    },
                  ])
                })
              }
            >
              <Plus className="h-3 w-3" />
              add input
            </button>
          </div>

          {/* ── outputs section — flush right, dots on the edge ── */}
          <div className="flex min-w-0 flex-col pt-1">
            <div className="px-2 text-right text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              Outputs
            </div>
            {outputMap.map((o, i) => (
              <div key={i} className="relative py-0.5 pl-0.5 pr-2">
                <Handle
                  type="source"
                  position={Position.Right}
                  id={o.name}
                  className={portHandleCls("out")}
                  style={{
                    background: dtypeInfo(outDtype(iface, o.node, o.port))
                      .color,
                  }}
                />
                <div className="flex items-center justify-end gap-1">
                  <input
                    className={`${chipCls} w-14 shrink-0 font-mono`}
                    defaultValue={o.name}
                    title="the out-socket's name on this card"
                    onBlur={(e) =>
                      setOut(i, { name: e.target.value || `out_${i + 1}` })
                    }
                    onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                  />
                  <select
                    className={`${chipCls} w-28 shrink-0 cursor-pointer bg-background`}
                    value={`${o.node}.${o.port}`}
                    title="which internal node.port this socket surfaces"
                    onChange={(e) => {
                      const dot = e.target.value.indexOf(".")
                      setOut(i, {
                        node: e.target.value.slice(0, dot),
                        port: e.target.value.slice(dot + 1),
                      })
                    }}
                  >
                    {iface.outs
                      /* plug-gated — an inner out is surfaceable when
                       * the body marked it (plugs_out); the row's
                       * current pick stays choosable even if stale */
                      .filter(
                        (c) =>
                          c.plugged ||
                          `${c.node}.${c.port}` === `${o.node}.${o.port}`
                      )
                      .map((c) => (
                      <option
                        key={`${c.node}.${c.port}`}
                        value={`${c.node}.${c.port}`}
                      >
                        {c.title}·{c.port}
                      </option>
                    ))}
                  </select>
                  <button
                    className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                    title="remove output"
                    onClick={() =>
                      set("output_map", outputMap.filter((_, j) => j !== i))
                    }
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            ))}
            <button
              className="nodrag mx-2 mb-1 flex h-5 items-center gap-1 self-end rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              onClick={() =>
                inspect(String(params.path ?? "")).then((r) => {
                  const src = r?.outs ?? iface.outs
                  set("output_map", [
                    ...outputMap,
                    {
                      name: `out_${outputMap.length + 1}`,
                      node: src[0]?.node ?? "",
                      port: src[0]?.port ?? "",
                    },
                  ])
                })
              }
            >
              <Plus className="h-3 w-3" />
              add output
            </button>
          </div>
        </div>
      )}

      {/* the Repeat block — iteration lives on the blueprint itself;
       * outNames feeds the stop-condition slot suggestions */}
      <RepeatFields
        tabId={tabId}
        nodeId={nodeId}
        params={params}
        /* the card's inputs are the bindable slots — each custom
         * input's internal target, labeled by its socket name,
         * deduped when two inputs feed the same slot */
        slots={[
          ...new Map(
            extraIns
              .filter((ex) => ex.node && ex.port)
              .map((ex) => [
                `${ex.node}.${ex.port}`,
                {
                  slot: `${ex.node}.${ex.port}`,
                  title: ex.name,
                  port: ex.port,
                },
              ])
          ).values(),
        ]}
        outNames={outputMap.map((o) => o.name)}
      />
    </div>
  )
}
