/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* NodePreview — the node drawn statically, same card shape as the
 * canvas but with plain divs instead of xyflow Handles (no RF context
 * in a dialog). Used by the View Code dialog and the "make a node"
 * compile preview — same convention as the canvas PortRow: dtype hugs
 * the socket, in → dot DTYPE name, out → name DTYPE dot. */

import { Play, Terminal } from "lucide-react"
import { dtypeInfo } from "./model/dtypes"
import { nodeIcon } from "./icons"
import type { RunbookNode } from "./model/types"

export function NodePreview({
  node,
  title,
  def,
  lang,
}: {
  node: RunbookNode
  title: string
  /** only icon + description are read — a NodeDef or a {description}
   *  partial (e.g. a compiled-but-not-installed node) both work */
  def?: { icon?: string; description?: string }
  lang: string
}) {
  const Icon = nodeIcon(def?.icon)
  const fn = node.params.function_name
  return (
    <div data-slot="node-preview" className="w-56 shrink-0">
      <div className="rounded border border-border/70 bg-card shadow-sm">
        <div className="flex items-center gap-1.5 border-b border-border/60 px-2 py-1.5">
          <Icon className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium">
            {title}
          </span>
          <Play className="h-3 w-3 shrink-0 text-muted-foreground/60" />
          <Terminal className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        </div>
        {def?.description && (
          <div className="px-2 pt-1 text-[10px] leading-3.5 text-muted-foreground/80 line-clamp-2">
            {def.description}
          </div>
        )}
        <div className="flex flex-col py-1">
          {node.in.map((p) => (
            <div
              key={`in-${p.id}`}
              className="flex items-center gap-1.5 px-2 py-0.5"
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full border-2 border-card"
                style={{ background: dtypeInfo(p.dtype).color }}
              />
              <span
                className="shrink-0 text-[9px] font-medium"
                style={{ color: dtypeInfo(p.dtype).color }}
              >
                {dtypeInfo(p.dtype).label}
              </span>
              <span className="min-w-0 flex-1 truncate text-[10px]">
                {p.id}
              </span>
            </div>
          ))}
          {node.out.map((p) => (
            <div
              key={`out-${p.id}`}
              className="flex items-center justify-end gap-1.5 px-2 py-0.5"
            >
              <span className="truncate text-right text-[10px]">{p.id}</span>
              <span
                className="shrink-0 text-[9px] font-medium"
                style={{ color: dtypeInfo(p.dtype).color }}
              >
                {dtypeInfo(p.dtype).label}
              </span>
              <span
                className="h-2 w-2 shrink-0 rounded-full border-2 border-card"
                style={{ background: dtypeInfo(p.dtype).color }}
              />
            </div>
          ))}
          {!node.in.length && !node.out.length && (
            <div className="px-2 py-0.5 text-[10px] text-muted-foreground/60">
              no ports
            </div>
          )}
        </div>
      </div>
      {/* function + language badge — bio's preview footer */}
      <div className="mt-2 flex items-center justify-center gap-2">
        {typeof fn === "string" && fn && (
          <span className="font-mono text-[10px] text-muted-foreground">
            {fn}()
          </span>
        )}
        {lang !== "plaintext" && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[9px] capitalize text-muted-foreground">
            {lang}
          </span>
        )}
      </div>
    </div>
  )
}
