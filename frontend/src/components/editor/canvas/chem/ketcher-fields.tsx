/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The Ketcher node's card body — the chemical sketch editor lives
 * inside the node itself (a value-carrier like sys:data, no run
 * needed to draw). Export format + the out handle sit under the
 * canvas; every stroke auto-exports (debounced) into params:
 *   value  — the serialized structure in `format` (the `value` out)
 *   struct — molfile/ket of the sketch, so a reopened card restores it
 *   format — the selected export encoding
 * A wired `molecule` in-port pre-loads the sketch (socket-mutes-param).
 * The editor bundle is ~5MB — it's React.lazy so the canvas stays fast
 * for graphs that never draw molecules. */

import { lazy, Suspense, useRef } from "react"
import { Handle, Position } from "@xyflow/react"
import { Loader2 } from "lucide-react"
import { useCanvas } from "../store"
import { cn } from "@/lib/utils"
import { dtypeInfo } from "../model/dtypes"
import { portHandleCls } from "../port-handle"
import type { PortSpec } from "../model/types"

const KetcherInner = lazy(() => import("./ketcher-inner"))

const chipCls =
  "nodrag h-5 rounded-md border border-border/60 bg-muted/40 px-1.5 text-[10px] outline-none focus:border-primary/60"

export function KetcherFields({
  tabId,
  nodeId,
  params,
  outPort,
}: {
  tabId: string
  nodeId: string
  params: Record<string, unknown>
  /** the `value` out-port — mounted on the format row (param claims
   *  the key, so the generic PortRow doesn't render it) */
  outPort?: PortSpec
}) {
  const apply = useCanvas((s) => s.apply)
  const format = String(params.format ?? "smiles")
  const formatRef = useRef(format)
  formatRef.current = format

  const commit = (kv: Record<string, unknown>) =>
    apply(
      tabId,
      Object.entries(kv).map(([key, value]) => ({
        op: "set_param" as const,
        id: nodeId,
        key,
        value,
      }))
    )

  return (
    <div className="relative flex flex-col py-0.5">
      {/* the sketch surface — nodrag/nowheel/nopan keep pointer strokes
       *  inside the editor instead of dragging the node/zooming the
       *  canvas */}
      <div className="nodrag nowheel nopan relative h-[700px] w-full">
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center gap-1.5 text-[10px] text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              loading editor…
            </div>
          }
        >
          <KetcherInner
            struct={String(params.struct ?? "")}
            format={format}
            onExport={(value, struct) =>
              commit({ value, struct, format: formatRef.current })
            }
          />
        </Suspense>
      </div>

      {/* format row — the export encoding + the node's out handle.
       * Changing format re-exports the sketch in the inner editor. */}
      <div className="relative flex h-6 items-center gap-1.5 px-2">
        {outPort && (
          <Handle
            type="source"
            position={Position.Right}
            id={outPort.id}
            className={portHandleCls("out")}
            style={{ background: dtypeInfo(outPort.dtype).color }}
          />
        )}
        <span className="w-12 shrink-0 text-[10px] text-muted-foreground">
          export
        </span>
        <select
          className={cn(`${chipCls} cursor-pointer bg-background`)}
          value={format}
          title="the encoding the `value` out-socket carries"
          onChange={(e) => commit({ format: e.target.value })}
        >
          <option value="smiles">SMILES</option>
          <option value="smiles-ext">Extended SMILES</option>
          <option value="smarts">SMARTS</option>
          <option value="molfile">Molfile V2000</option>
          <option value="molfile-v3000">Molfile V3000</option>
          <option value="rxn">RXN V2000</option>
          <option value="rxn-v3000">RXN V3000</option>
          <option value="sdf">SDF V2000</option>
          <option value="inchi">InChI</option>
          <option value="inchikey">InChIKey</option>
          <option value="cml">CML</option>
          <option value="cdxml">CDXML</option>
          <option value="ket">KET (JSON)</option>
          <option value="fasta">FASTA</option>
          <option value="sequence">Sequence</option>
        </select>
        <span className="ml-auto truncate font-mono text-[9px] text-muted-foreground/70">
          {String(params.value ?? "").slice(0, 24)}
        </span>
      </div>
    </div>
  )
}
