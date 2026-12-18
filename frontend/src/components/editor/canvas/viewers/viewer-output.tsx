/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Node-output → viewer dispatch. A `sys:view:*` node commits its merged
 * spec as an inline artifact with dtype `view:ngl` / `view:higlass`;
 * small artifacts surface through /outputs as `value`. This maps that
 * dtype to the right component — the console slot IS the node's output
 * surface (same rule as LogLine: what the node produced is what shows). */

import type { OrchNodeOutput } from "@/lib/api"
import { NGLViewer } from "./ngl-viewer"
import { HiGlassViewer } from "./higlass-viewer"
import { VitessceViewer } from "./vitessce"

const KINDS: Record<string, "ngl" | "higlass" | "spatial"> = {
  "view:ngl": "ngl",
  "view:higlass": "higlass",
  "view:spatial": "spatial",
}

export function viewerSpecOf(
  outputs: OrchNodeOutput[] | undefined
): { kind: "ngl" | "higlass" | "spatial"; spec: Record<string, unknown> } | null {
  const out = outputs?.find((o) => KINDS[o.dtype ?? ""])
  if (!out || out.value == null || typeof out.value !== "object")
    return null
  return {
    kind: KINDS[out.dtype ?? ""],
    spec: out.value as Record<string, unknown>,
  }
}

export function ViewerOutput({
  outputs,
  ws,
  viewerId,
}: {
  outputs: OrchNodeOutput[] | undefined
  /** workspace id — binds file_path resolution to this runbook's ws */
  ws?: string
  /** stable viewer id for the agent surface (ngl:<viewerId>) */
  viewerId?: string
}) {
  const v = viewerSpecOf(outputs)
  if (!v)
    return (
      <span className="px-2 py-1 text-muted-foreground">
        run the node to build the scene
      </span>
    )
  if (v.kind === "ngl")
    return (
      <NGLViewer
        spec={v.spec as never}
        height="100%"
        ws={ws}
        viewerId={viewerId}
      />
    )
  if (v.kind === "spatial")
    return <VitessceViewer spec={v.spec} height="100%" ws={ws} />
  const viewconf = (v.spec.viewconf ?? v.spec) as Record<string, unknown>
  return <HiGlassViewer viewconf={viewconf} height="100%" />
}
