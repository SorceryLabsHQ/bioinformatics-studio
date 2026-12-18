/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { ChevronDown } from "lucide-react"
import type { HubNodeSpec } from "@/lib/api"
import { dtypeInfo, patternFor } from "@/components/editor/canvas/model/dtypes"
import { useNodePattern } from "@/lib/appearance"
import { cn } from "@/lib/utils"

/* Registry node card — static replica of the canvas node chrome, built
 * after Sorcery Studio's CanvasStyleNodeCard: 240px card, striped
 * language-tinted header with a chevron + language pill, description +
 * tags + function-name body, then a separated ports section whose rows
 * carry handle dots straddling the card edge and dtype pill badges.
 * Sorcery's own dtypeInfo registry supplies the dot/badge colors so the
 * dtype semantics match the canvas exactly. */

/** Bio's card width — the visual spec these cards replicate */
const CARD_W = 240

/* language → header tint + badge colors (Bio's CustomNode mapping:
 * python violet, R amber, bash/shell sky, anything else neutral) */
const LANG_STYLE: Record<
  string,
  { headerBg: string; stripe: string; badgeBg: string; badgeText: string; badgeBorder: string }
> = {
  python: {
    headerBg: "rgba(139, 92, 246, 0.10)",
    stripe: "rgba(139, 92, 246, 0.12)",
    badgeBg: "rgba(139, 92, 246, 0.10)",
    badgeText: "#8b5cf6",
    badgeBorder: "rgba(139, 92, 246, 0.20)",
  },
  r: {
    headerBg: "rgba(245, 158, 11, 0.10)",
    stripe: "rgba(245, 158, 11, 0.12)",
    badgeBg: "rgba(245, 158, 11, 0.10)",
    badgeText: "#d97706",
    badgeBorder: "rgba(245, 158, 11, 0.20)",
  },
  bash: {
    headerBg: "rgba(14, 165, 233, 0.10)",
    stripe: "rgba(14, 165, 233, 0.12)",
    badgeBg: "rgba(14, 165, 233, 0.10)",
    badgeText: "#0284c7",
    badgeBorder: "rgba(14, 165, 233, 0.20)",
  },
}
LANG_STYLE.shell = LANG_STYLE.bash
LANG_STYLE.sh = LANG_STYLE.bash

const NEUTRAL_STYLE = {
  headerBg: "color-mix(in srgb, var(--muted) 50%, transparent)",
  stripe: "rgba(107, 114, 128, 0.08)",
  badgeBg: "var(--background)",
  badgeText: "var(--muted-foreground)",
  badgeBorder: "var(--border)",
}

interface PortSpec {
  name: string
  type?: string
  description?: string
  id?: string
  dtype?: string
  required?: boolean
  multi?: boolean
  [k: string]: unknown
}

/* Registry specs are untrusted JSON — legacy packs have shipped ports as
 * repr-strings and ports with non-string fields. Normalizing here keeps a
 * malformed spec from crashing the whole detail view. Unknown keys (id,
 * default_value, …) are preserved so the editor doesn't lose them on save. */
export function toPorts(value: unknown): PortSpec[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((p): p is Record<string, unknown> => p !== null && typeof p === "object")
    .map((p) => ({
      ...p,
      name: typeof p.name === "string" ? p.name : String(p.name ?? "?"),
      type: typeof p.type === "string" ? p.type : "any",
      description: typeof p.description === "string" ? p.description : "",
    }))
}

/* handle dot — Bio renders a 10px socket at -5px so it straddles the card
 * edge, ringed by the background color so it reads on the border */
function HandleDot({ color }: { color: string }) {
  return (
    <div
      aria-hidden
      className="shrink-0 rounded-full border-2 border-background"
      style={{
        background: color,
        width: 10,
        height: 10,
        boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.1)",
      }}
    />
  )
}

/* dtype label — same as the canvas PortRow's dtypeEl: plain colored
 * text, no pill. `str`, `file`, `track`… read exactly like the sockets
 * on a dropped node */
function TypeBadge({ type, multi }: { type: string; multi?: boolean }) {
  const info = dtypeInfo(type || "any")
  return (
    <span
      className="shrink-0 text-[9px] font-medium"
      style={{ color: info.color }}
    >
      {info.label}
      {multi ? "[]" : ""}
    </span>
  )
}

function PortRow({ port, dir }: { port: PortSpec; dir: "in" | "out" }) {
  const dtype =
    typeof port.dtype === "string" ? port.dtype : (port.type ?? "any")
  const info = dtypeInfo(dtype || "any")
  // the port's human name is what users wire — `id` (input_0, input_1…)
  // is the generated handle key, not a label worth showing
  const label =
    typeof port.name === "string" && port.name
      ? port.name
      : typeof port.id === "string"
        ? port.id
        : "?"
  return (
    <div
      className={cn(
        "relative flex h-8 items-center px-3",
        dir === "out" && "justify-end",
      )}
      title={port.description || info.description}
    >
      <div
        className={cn(
          "absolute top-1/2 z-10 -translate-y-1/2",
          dir === "in" ? "-left-[5px]" : "-right-[5px]",
        )}
      >
        <HandleDot color={info.color} />
      </div>
      <div
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium text-foreground",
          dir === "in" ? "ml-2" : "mr-2",
          dir === "out" && "justify-end text-right",
        )}
      >
        {dir === "out" && port.description && (
          <span
            className="min-w-0 flex-1 truncate text-[10px] font-normal text-muted-foreground"
            title={port.description}
          >
            {port.description}
          </span>
        )}
        <span className="shrink-0">
          {label}
          {port.required === true && <span className="text-destructive">*</span>}
        </span>
        <TypeBadge type={dtype} multi={port.multi} />
        {dir === "in" && port.description && (
          <span
            className="min-w-0 flex-1 truncate text-[10px] font-normal text-muted-foreground"
            title={port.description}
          >
            {port.description}
          </span>
        )}
      </div>
    </div>
  )
}

export function NodeCard({
  node,
  issues,
  className,
}: {
  node: HubNodeSpec
  /** validation issues for this node — renders a red list under the card */
  issues?: { code: string; message: string }[]
  className?: string
}) {
  const inputs = toPorts(node.inputs)
  const outputs = toPorts(node.outputs)
  const tags = Array.isArray(node.tags)
    ? (node.tags as unknown[]).filter((t): t is string => typeof t === "string")
    : []
  const description = typeof node.description === "string" ? node.description : ""
  const title =
    [node.title, node.function_name, node.node_id].find(
      (v) => typeof v === "string" && v,
    ) ?? "Untitled Node"
  const lang = typeof node.language === "string" ? node.language.toLowerCase() : "python"
  const ls = LANG_STYLE[lang] ?? NEUTRAL_STYLE
  const fn = typeof node.function_name === "string" ? node.function_name : ""
  const pattern = useNodePattern()

  return (
    <div className={cn("h-full shrink-0", className)} style={{ width: CARD_W }}>
      <div
        className="relative flex h-full flex-col rounded-md border border-border bg-card shadow-md"
        style={{ overflow: "visible" }}
      >
        {/* textured language-tinted header — Bio's CustomNode chrome:
         * chevron + title left, language pill right; texture follows
         * the Appearance → Node pattern setting like the canvas */}
        <div
          className="relative flex items-center justify-between gap-2 overflow-hidden rounded-t-md border-b border-border px-3 py-2"
          style={{
            backgroundColor: ls.headerBg,
            ...patternFor(pattern, ls.stripe),
          }}
        >
          <div className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <div className="truncate text-sm font-medium text-foreground">
              {title}
            </div>
          </div>
          <div
            className="relative z-10 shrink-0 rounded-full border px-2 py-0.5 text-xs"
            style={{
              backgroundColor: ls.badgeBg,
              color: ls.badgeText,
              borderColor: ls.badgeBorder,
            }}
          >
            {lang || "python"}
          </div>
        </div>

        {/* body — description, tags, function-name badge (Bio puts it
         * right-aligned under the description). Content stays
         * top-justified: the ports block follows directly, leftover
         * height sits empty at the card bottom */}
        <div className="p-3">
          {description && (
            <div className="mb-2 line-clamp-2 text-xs text-muted-foreground">
              {description}
            </div>
          )}
          {tags.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1">
              {tags.map((t) => (
                <span
                  key={t}
                  className="rounded bg-muted/50 px-1 py-0.5 text-[9px] text-muted-foreground/70"
                >
                  {t}
                </span>
              ))}
            </div>
          )}
          <div className="flex justify-end">
            <div className="rounded-sm border border-border bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
              {fn || "function"}
            </div>
          </div>
        </div>

        {/* ports — separated section, Bio-style 32px rows with handle
         * dots straddling the card edge */}
        <div className="border-t border-border">
          {inputs.length > 0 && (
            <div className="py-1">
              {inputs.map((p, i) => (
                <PortRow key={`in-${p.id ?? p.name ?? i}`} port={p} dir="in" />
              ))}
            </div>
          )}
          {outputs.length > 0 && (
            <div className={cn("py-1", inputs.length > 0 && "border-t border-border")}>
              {outputs.map((p, i) => (
                <PortRow key={`out-${p.id ?? p.name ?? i}`} port={p} dir="out" />
              ))}
            </div>
          )}
          {inputs.length === 0 && outputs.length === 0 && (
            <div className="py-3 text-center text-[10px] text-muted-foreground">
              No ports
            </div>
          )}
        </div>
      </div>

      {issues && issues.length > 0 && (
        <ul className="mt-1 rounded border border-destructive/30 bg-destructive/5 px-2 py-1 text-[10px] text-destructive">
          {issues.map((i, idx) => (
            <li key={idx}>
              {i.code}: {i.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
