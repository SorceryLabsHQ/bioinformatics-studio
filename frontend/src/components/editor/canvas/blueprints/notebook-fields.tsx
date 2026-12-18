/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The Notebook node's designed body — a recorder, not an executor:
 * tagged nodes' outputs are journaled into a .nbk file.
 *   title    — the section heading the run's blocks land under
 *   path     — the .nbk file; the `path` out handle lives on this
 *              row (the param claims the key, so the generic PortRow
 *              skips it — same convention as ketcher's `value`)
 *   file     — `stamp` (filename timestamp: none | prefix | suffix)
 *              decides whether every run gets a fresh journal, and
 *              `mode` (append | replace) applies when it doesn't
 *   captures — node-tag list (Router's Inputs pattern): each entry's
 *              node output is written to the notebook at run time;
 *              a wired `in` edge is captured too, shown as a chip */

import { useEffect, useState } from "react"
import { Plus, X } from "lucide-react"
import { Handle, Position } from "@xyflow/react"
import { api, type Routine } from "@/lib/api"
import { useCanvas } from "../store"
import { nodeDef } from "../model/registry"
import { cn } from "@/lib/utils"
import { dtypeInfo } from "../model/dtypes"
import { portHandleCls } from "../port-handle"
import type { PortSpec } from "../model/types"

const chipCls =
  "nodrag h-5 rounded-md border border-border/60 bg-muted/40 px-1.5 text-[10px] outline-none focus:border-primary/60"

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-6 items-start gap-1.5 px-2 py-0.5">
      <span className="w-12 shrink-0 truncate pt-0.5 text-[10px] leading-5 text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  )
}

type Capture = { node: string; label?: string }

function capturesOf(v: unknown): Capture[] {
  return Array.isArray(v)
    ? v.map((c) =>
        c && typeof c === "object"
          ? {
              node: String((c as Capture).node ?? ""),
              label:
                typeof (c as Capture).label === "string" && (c as Capture).label
                  ? (c as Capture).label
                  : undefined,
            }
          : { node: String(c) }
      )
    : []
}

export function NotebookFields({
  tabId,
  nodeId,
  params,
  outPort,
}: {
  tabId: string
  nodeId: string
  params: Record<string, unknown>
  /** the `path` out-port — param-claimed, mounted on the path row */
  outPort?: PortSpec
}) {
  const apply = useCanvas((s) => s.apply)
  const p: Record<string, unknown> = {
    title: "",
    path: "",
    stamp: "none",
    mode: "append",
    ai_parse: false,
    ai_agent: "",
    ai_mode: "append",
    ...params,
  }
  const set = (k: string, v: unknown) =>
    apply(tabId, [{ op: "set_param", id: nodeId, key: k, value: v }])
  const captures = capturesOf(p.captures)
  const setCapture = (i: number, patch: Partial<Capture>) =>
    set(
      "captures",
      captures.map((c, j) => (j === i ? { ...c, ...patch } : c))
    )
  const stamp = String(p.stamp)

  /* taggable nodes — everything except this node itself */
  const nodes = useCanvas((s) => s.docs[tabId]?.model.nodes)
  const taggable = (nodes ?? [])
    .filter((n) => n.id !== nodeId)
    .map((n) => ({
      id: n.id,
      title: n.label ?? nodeDef(n.ref)?.title ?? n.ref,
    }))
  /* a wired `in` edge is captured too — read-only chip, unlink to drop */
  const edges = useCanvas((s) => s.docs[tabId]?.model.edges)
  const wiredFrom = (edges ?? [])
    .find((e) => e.to === `${nodeId}.in`)
    ?.from.split(".")[0]

  /* ai_parse — when on, the picked routine (Agents panel) is fired
   * after the raw capture lands; it reads this run's section and
   * appends its own analysis. Roster hydrates lazily — off is the
   * common case and the select is disabled then anyway */
  const aiOn = p.ai_parse === true || p.ai_parse === "true"
  const aiAgent = String(p.ai_agent || "")
  const aiMode = String(p.ai_mode || "append")
  const [agents, setAgents] = useState<Routine[]>([])
  useEffect(() => {
    if (!aiOn) return
    let live = true
    api
      .routines()
      .then((r) => live && setAgents(r.routines))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [aiOn])

  return (
    <div className="flex flex-col py-0.5">
      {/* title — the heading the run's captured blocks group under */}
      <Row label="title">
        <input
          className={`${chipCls} min-w-0 flex-1 bg-background`}
          defaultValue={String(p.title)}
          placeholder="campaign journal"
          title="section heading written into the notebook for this run"
          onBlur={(e) => set("title", e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
      </Row>

      {/* path — the .nbk file; the `path` out handle rides this row so
       * downstream nodes can chain after the write */}
      <Row label="path">
        {outPort && (
          <Handle
            type="source"
            position={Position.Right}
            id={outPort.id}
            className={portHandleCls("out")}
            style={{ background: dtypeInfo(outPort.dtype).color }}
          />
        )}
        <input
          className={`${chipCls} min-w-0 flex-1 bg-background font-mono`}
          defaultValue={String(p.path)}
          placeholder="logs/hits.nbook"
          title="the .nbk/.nbook file captured blocks are written to (workspace-relative)"
          onBlur={(e) => set("path", e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
      </Row>

      {/* file row — stamp picks where the run timestamp lands in the
       * filename (a stamped name = a fresh journal every run, so mode
       * is disabled); with no stamp, mode picks append vs replace */}
      <Row label="file">
        <select
          className={`${chipCls} w-20 cursor-pointer bg-background`}
          value={stamp}
          title="filename timestamp — stamp every run into its own journal file"
          onChange={(e) => set("stamp", e.target.value)}
        >
          <option value="none">no stamp</option>
          <option value="prefix">ts_ prefix</option>
          <option value="suffix">_ts suffix</option>
        </select>
        <select
          className={cn(
            `${chipCls} w-20 cursor-pointer bg-background`,
            stamp !== "none" && "cursor-not-allowed opacity-40"
          )}
          value={String(p.mode)}
          disabled={stamp !== "none"}
          title={
            stamp !== "none"
              ? "stamped filenames are always fresh — mode doesn't apply"
              : "append adds to the file; replace overwrites it"
          }
          onChange={(e) => set("mode", e.target.value)}
        >
          <option value="append">append</option>
          <option value="replace">replace</option>
        </select>
        <span className="ml-auto text-[9px] text-muted-foreground/60">
          {stamp !== "none" ? "new file per run" : "same file every run"}
        </span>
      </Row>

      {/* ai row — off by default; on, the picked routine reads the
       * just-written section and appends its analysis after the raw
       * capture (never replaces it) */}
      <Row label="ai">
        <input
          type="checkbox"
          className="nodrag mt-1 h-3.5 w-3.5 shrink-0 accent-primary"
          checked={aiOn}
          title="ai parsing — after the raw capture is logged, fire this agent to read the section and append its analysis"
          onChange={(e) => set("ai_parse", e.target.checked)}
        />
        <select
          className={cn(
            `${chipCls} min-w-0 flex-1 cursor-pointer bg-background`,
            !aiAgent && "text-muted-foreground",
            !aiOn && "cursor-not-allowed opacity-40"
          )}
          value={aiAgent}
          disabled={!aiOn}
          title="the Agents-panel routine to run — it reads this run's section and appends its findings"
          onChange={(e) => set("ai_agent", e.target.value)}
        >
          <option value="">← pick agent</option>
          {[...agents]
            .sort(
              (x, y) => Number(y.builtin ?? false) - Number(x.builtin ?? false)
            )
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.builtin ? " · built-in" : ""}
                {a.enabled ? "" : " (off)"}
              </option>
            ))}
          {aiAgent && !agents.some((a) => a.id === aiAgent) && (
            <option value={aiAgent}>{aiAgent} (gone)</option>
          )}
        </select>
        <select
          className={cn(
            `${chipCls} w-[4.7rem] shrink-0 cursor-pointer bg-background`,
            !aiOn && "cursor-not-allowed opacity-40"
          )}
          value={aiMode}
          disabled={!aiOn}
          title={
            aiMode === "overwrite"
              ? "overwrite — the agent writes this run's section itself (tables, images, any block) from the captured data; raw JSON lands only if the agent can't run"
              : "append — the raw capture stays verbatim; the agent adds an analysis section after it"
          }
          onChange={(e) => set("ai_mode", e.target.value)}
        >
          <option value="append">append</option>
          <option value="overwrite">overwrite</option>
        </select>
        {aiOn && (
          <span className="shrink-0 self-center text-[9px] text-muted-foreground/60">
            {agents.length === 0
              ? "create one in Agents"
              : aiMode === "overwrite"
                ? "agent writes the section"
                : "appends after the raw log"}
          </span>
        )}
      </Row>

      {/* captures — tagged nodes whose outputs get journaled. Same
       * tag-picker as the Router's inputs. */}
      <div className="px-2 pt-1 text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
        Capture outputs
      </div>
      <div className="flex flex-col gap-1 px-2 py-0.5">
        {wiredFrom && (
          <span
            className={`${chipCls} flex items-center gap-1 font-mono text-foreground/80`}
            title="fed by the wired `in` edge — unlink it to drop this capture"
          >
            ⚡ {taggable.find((n) => n.id === wiredFrom)?.title ?? wiredFrom}
          </span>
        )}
        {captures.map((c, i) => (
          <div key={i} className="flex items-center gap-1">
            <input
              className={`${chipCls} w-20 shrink-0`}
              defaultValue={c.label ?? ""}
              placeholder="label"
              title="optional block caption — defaults to the node's title"
              onBlur={(e) =>
                setCapture(i, { label: e.target.value || undefined })
              }
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
            <select
              className={cn(
                `${chipCls} min-w-0 flex-1 cursor-pointer bg-background`,
                !c.node && "text-muted-foreground"
              )}
              value={c.node}
              title="the node whose output is captured into the notebook"
              onChange={(e) => setCapture(i, { node: e.target.value })}
            >
              <option value="">← pick node</option>
              {taggable.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.title}
                </option>
              ))}
              {c.node && !taggable.some((n) => n.id === c.node) && (
                <option value={c.node}>{c.node} (gone)</option>
              )}
            </select>
            <button
              className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
              title="remove capture"
              onClick={() =>
                set("captures", captures.filter((_, j) => j !== i))
              }
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        <button
          className="nodrag flex h-5 items-center gap-1 self-start rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
          onClick={() =>
            set("captures", [...captures, { node: "" }])
          }
        >
          <Plus className="h-3 w-3" />
          add capture
        </button>
        {captures.length === 0 && !wiredFrom && (
          <div className="text-[9px] text-muted-foreground/60">
            tag nodes whose outputs should be journaled — or wire an
            edge into `in`
          </div>
        )}
      </div>
    </div>
  )
}
