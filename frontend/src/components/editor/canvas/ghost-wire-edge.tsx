/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* RUNE ghost wire — an edge suggestion between two nodes that BOTH
 * already exist on the canvas, unwired. Not a node preview: the model
 * is answering the graph-completion question ("these two probably
 * connect") rather than the continuation question. Renders as the
 * same dashed-animated bezier language as ghost-node wiring, plus a
 * floating pill mid-edge carrying the confidence and the accept/reject
 * decision — the only interactive surface, since a thin edge is no
 * click target. Lives only in the xyflow overlay; accepting is the
 * sole path to a real model edge. */

import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
  type Edge,
} from "@xyflow/react"
import { Check, X } from "lucide-react"

export interface GhostWireData extends Record<string, unknown> {
  confidence: number
  onAccept: () => void
  onReject: () => void
}

export type GhostWireEdgeType = Edge<GhostWireData, "ghostWire">

export function GhostWireEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  markerEnd,
}: EdgeProps<GhostWireEdgeType>) {
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  })
  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={markerEnd}
        style={{
          strokeDasharray: "5 5",
          stroke: "var(--primary, #7c9cf5)",
          strokeWidth: 1.5,
          opacity: 0.7,
        }}
      />
      <EdgeLabelRenderer>
        <div
          style={{
            transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
          }}
          className="nodrag nopan pointer-events-auto absolute z-10 flex items-center gap-1 rounded-full border border-primary/50 bg-card px-1.5 py-0.5 shadow-md"
        >
          <span className="px-1 text-[9px] font-semibold text-primary">
            {Math.round((data?.confidence ?? 0) * 100)}%
          </span>
          <button
            className="flex h-5 w-5 items-center justify-center rounded-full bg-emerald-600 text-white transition-transform hover:scale-110 hover:bg-emerald-500"
            title="wire these nodes"
            onClick={(e) => {
              e.stopPropagation()
              data?.onAccept()
            }}
          >
            <Check className="h-3 w-3" />
          </button>
          <button
            className="flex h-5 w-5 items-center justify-center rounded-full text-muted-foreground transition-transform hover:scale-110 hover:text-destructive"
            title="dismiss"
            onClick={(e) => {
              e.stopPropagation()
              data?.onReject()
            }}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </EdgeLabelRenderer>
    </>
  )
}
