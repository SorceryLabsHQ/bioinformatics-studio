/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Custom node registry — installed node-pack defs. A pack node's
 * palette ref is "custom:<node_id>"; the runbook node it instantiates
 * carries runtime_ref (sys:script:<lang>) so the backend's language
 * dispatch recognizes it, with params {code, function_name} as the
 * execution contract and env for the interpreter pin. */

import type { CustomNodeEntry } from "@/lib/api"
import type { NodeDef } from "./registry"

export type { CustomNodeEntry }

const CUSTOM = new Map<string, NodeDef>()

export function toNodeDef(e: CustomNodeEntry): NodeDef {
  return {
    ref: e.ref || `custom:${e.node_id}`,
    runtime_ref: e.runtime_ref,
    title: e.title,
    kind: (e.kind as NodeDef["kind"]) || "script",
    category: "Custom",
    language: e.language,
    icon: "Puzzle",
    description: e.description,
    tags: Array.isArray(e.tags)
      ? e.tags.filter((t): t is string => typeof t === "string")
      : undefined,
    params: { ...(e.params ?? {}) },
    env: e.env ?? {},
    in: (e.in ?? []).map((p) => ({ ...p })),
    out: (e.out ?? []).map((p) => ({ ...p })),
  }
}

/** Replace the whole installed set — palette re-render reads CUSTOM. */
export function setCustomNodes(entries: CustomNodeEntry[]): void {
  CUSTOM.clear()
  for (const e of entries) CUSTOM.set(`custom:${e.node_id}`, toNodeDef(e))
}

export function customDef(ref: string): NodeDef | undefined {
  return CUSTOM.get(ref)
}

export function customGroups(): { group: string; defs: NodeDef[] }[] {
  const defs = [...CUSTOM.values()]
  return defs.length ? [{ group: "Custom", defs }] : []
}

export function customNodeIds(): string[] {
  return [...CUSTOM.keys()]
}
