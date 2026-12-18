/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* RUNE ghost node — the real SorceryNode card, reused verbatim inside a
 * ghost shell: same design, same port rows, same handles, impossible to
 * drift from what a dropped node looks like. The shell owns everything
 * that makes it a preview — translucency, the dashed border, the
 * accept/reject footer, inert content. Handles inside mount against the
 * ghost's xyflow node id (useNodeId context), so predicted edges anchor
 * exactly the way they would on a real node. Lives ONLY in the xyflow
 * overlay layer: never in the runbook model, never serialized. */

import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { ArrowLeft, ArrowRight, Check, Code, Sparkles, X } from "lucide-react"
import { useState } from "react"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { NodeCodeDialog } from "./node-code-dialog"
import { nodeDef } from "./model/registry"

import { SorceryNode, type FlowNodeData } from "./flow-node"

export interface GhostData extends Record<string, unknown> {
  /** the full real-card payload — node fabricated from the local def */
  flowData: FlowNodeData
  /** 0..1 relative confidence within this suggestion set */
  confidence: number
  /** def description — surfaced by the shell when the card renders
   *  collapsed, since the card hides its own body then */
  desc?: string
  /** nodeDef(type) unresolved — nothing to fabricate; the shell shows
   *  the fallback instead of a real card */
  unavailable?: boolean
  type: string
  label: string
  onAccept: () => void
  onReject: () => void
  onContinue: () => void
  /** chained fetch came back empty — this branch dead-ends */
  terminal?: boolean
  /** "in" marks a predecessor ghost — its chain arrow points upstream */
  dir?: "in"
  /** part of the hovered branch path — render at full strength */
  inPath?: boolean
  onHover?: (key: string | null) => void
}

export type GhostFlowNode = Node<GhostData, "sorceryGhost">

export function GhostNode({ id, data }: NodeProps<GhostFlowNode>) {
  const [codeOpen, setCodeOpen] = useState(false)
  const chainArrow = (
    <button
      className="nodrag pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-primary/50 bg-card text-primary shadow-none transition-transform hover:scale-110 hover:border-primary hover:bg-primary hover:text-primary-foreground"
      title={
        data.dir === "in"
          ? "continue upstream — what feeds this node?"
          : "continue — what comes after this node?"
      }
      onClick={(e) => {
        e.stopPropagation()
        data.onContinue()
      }}
    >
      {data.dir === "in" ? (
        <ArrowLeft className="h-3.5 w-3.5" />
      ) : (
        <ArrowRight className="h-3.5 w-3.5" />
      )}
    </button>
  )
  const menu = (
    <ContextMenuContent className="w-44">
      <ContextMenuItem onSelect={() => setCodeOpen(true)}>
        <Code className="mr-2 h-3.5 w-3.5" /> view code
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem disabled={data.unavailable} onSelect={() => data.onAccept()}>
        <Check className="mr-2 h-3.5 w-3.5" /> accept
      </ContextMenuItem>
      {!data.terminal && (
        <ContextMenuItem onSelect={() => data.onContinue()}>
          {data.dir === "in" ? (
            <><ArrowLeft className="mr-2 h-3.5 w-3.5" /> continue upstream</>
          ) : (
            <><ArrowRight className="mr-2 h-3.5 w-3.5" /> continue</>
          )}
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => data.onReject()}>
        <X className="mr-2 h-3.5 w-3.5" /> reject
      </ContextMenuItem>
    </ContextMenuContent>
  )
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
    <div
      style={{
        width: 300,
        borderRadius: 6,
        border: data.inPath
          ? "2px dashed transparent"
          : "2px dashed var(--primary, #7c9cf5)",
        background: "color-mix(in srgb, var(--card, #1c1c22) 94%, transparent)",
        opacity: data.inPath ? 1 : 0.9,
      }}
      className="relative transition-opacity hover:opacity-100"
      onMouseEnter={() => data.onHover?.("self")}
      onMouseLeave={() => data.onHover?.(null)}
    >
      {data.inPath && (
        <svg
          className="pointer-events-none absolute inset-0 z-0 h-full w-full"
          aria-hidden
        >
          <rect
            x="1.5"
            y="1.5"
            width="calc(100% - 3px)"
            height="calc(100% - 3px)"
            rx="6"
            fill="none"
            stroke="var(--primary, #7c9cf5)"
            strokeWidth="2"
            strokeDasharray="7 5"
          >
            <animate
              attributeName="stroke-dashoffset"
              from="0"
              to="-24"
              dur="2.4s"
              repeatCount="indefinite"
            />
          </rect>
        </svg>
      )}
      <div
        className="flex items-center justify-center gap-1.5 rounded-t-[5px] px-2 py-1 text-[9px] font-semibold uppercase tracking-[0.14em]"
        style={{
          background: "color-mix(in srgb, var(--primary, #7c9cf5) 28%, transparent)",
          color: "var(--primary, #7c9cf5)",
        }}
      >
        <Sparkles className="h-2.5 w-2.5" />
        rune suggestion — {Math.round(data.confidence * 100)}% match
      </div>
      {data.flowData && !data.unavailable ? (
        /* inert preview — the card is the design, not a control surface:
         * params, run and resize stay frozen until accept materializes
         * the real node */
        <>
          {data.flowData.collapsed &&
            (data.flowData.node.out ?? []).map((port, i) => (
              <Handle
                key={`out-${port.id}`}
                type="source"
                position={Position.Right}
                id={port.id}
                isConnectable={false}
                style={{
                  top: `${(((i + 1) / ((data.flowData.node.out?.length ?? 1) + 1)) * 100).toFixed(1)}%` as unknown as number,
                  width: 7,
                  height: 7,
                  borderRadius: 9999,
                  border: 0,
                  background: "var(--muted-foreground)",
                  opacity: 0.7,
                  zIndex: 10,
                }}
              />
            ))}
          {data.flowData.collapsed &&
            (data.flowData.node.in ?? []).map((port, i) => (
              <Handle
                key={port.id}
                type="target"
                position={Position.Left}
                id={port.id}
                isConnectable={false}
                style={{
                  top: `${(((i + 1) / ((data.flowData.node.in?.length ?? 1) + 1)) * 100).toFixed(1)}%` as unknown as number,
                  width: 7,
                  height: 7,
                  borderRadius: 9999,
                  border: 0,
                  background: "var(--muted-foreground)",
                  opacity: 0.7,
                  zIndex: 10,
                }}
              />
            ))}
          <div className="pointer-events-none" aria-hidden>
            {data.flowData.collapsed ? (
              /* clip to the header row — SorceryNode's own collapse is
               * a data-node feature and pack nodes keep rendering
               * params+Run, which is noise in a preview */
              <div style={{ maxHeight: 30, overflow: "hidden" }}>
                <SorceryNode id={id} data={data.flowData} selected={false} />
              </div>
            ) : (
              <SorceryNode id={id} data={data.flowData} selected={false} />
            )}
          </div>
          {data.flowData.collapsed && data.desc && (
            <div className="mb-6 px-2 pb-1 pt-1 text-[9px] leading-relaxed text-muted-foreground/80">
              {data.desc}
            </div>
          )}
        </>
      ) : (
        <div className="px-2 py-1.5">
          <div className="truncate text-[11px] font-medium">{data.label}</div>
          <div className="text-[9px] text-muted-foreground/60">not installed</div>
        </div>
      )}
      <div className="pointer-events-none absolute inset-x-0 -bottom-4 z-30 flex items-center justify-center gap-2">
        {/* the chain arrow sits on the edge it travels toward: upstream
         * chains lead with it on the left, downstream chains trail it
         * on the right — the row reads in the direction the branch grows.
         * hover fills primary, so the icon flips to primary-foreground:
         * accent-on-accent was rendering the arrow invisible */}
        {!data.terminal && data.dir === "in" && chainArrow}
        <button
          className={
            data.unavailable
              ? "nodrag pointer-events-auto flex h-8 cursor-not-allowed items-center gap-1 rounded-full border border-border/40 bg-card px-3 text-[10px] font-semibold text-muted-foreground/40 shadow-lg"
              : "nodrag pointer-events-auto flex h-8 items-center gap-1 rounded-full border border-emerald-500/60 bg-emerald-600 px-3 text-[10px] font-semibold text-white transition-transform hover:scale-105 hover:bg-emerald-500"
          }
          disabled={data.unavailable}
          title={data.unavailable ? "not installed locally" : "accept suggestion"}
          onClick={(e) => {
            e.stopPropagation()
            data.onAccept()
          }}
        >
          <Check className="h-3.5 w-3.5" /> accept
        </button>
        <button
          className="nodrag pointer-events-auto flex h-8 items-center gap-1 rounded-full border border-border/60 bg-card px-3 text-[10px] font-semibold text-muted-foreground transition-transform hover:scale-105 hover:border-destructive/60 hover:text-destructive"
          title="dismiss suggestion"
          onClick={(e) => {
            e.stopPropagation()
            data.onReject()
          }}
        >
          <X className="h-3.5 w-3.5" /> reject
        </button>
        {!data.terminal && data.dir !== "in" && chainArrow}
      </div>
    </div>
      </ContextMenuTrigger>
      {menu}
      {data.flowData && (
        <NodeCodeDialog
          open={codeOpen}
          onOpenChange={setCodeOpen}
          node={data.flowData.node}
          title={data.label}
          def={nodeDef(data.type)}
        />
      )}
    </ContextMenu>
  )
}
