/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Quick-add wiring — the "connected insert" gesture: drag an edge off a
 * socket and release on empty canvas → a picker spawns the chosen node
 * at the drop point, already wired to the dragged socket. Every pure
 * helper lives here so the model layer stays renderer-free (xyflow
 * adapts in use-quick-add.ts) and each step is independently testable.
 *
 * The contract mirrors sorcery-studio's QuickAddMenu: the menu
 * offers EVERY def (pick-anything), wiring is best-effort — a pick with
 * no dtype-compatible socket still lands the node, unconnected. */

import { compatible } from "./dtypes"
import type { GraphOp } from "./ops"
import { instantiate, nodeDef, SYSTEM_NODES, type NodeDef } from "./registry"
import { joinRef, type PortSpec, type Runbook } from "./types"

/** the socket a connection drag started on */
export interface QuickAddFrom {
  nodeId: string
  portId: string
  /** "out" = dragged off a source handle → wire into the new node's
   *  input; "in" = dragged off a target handle → wire from its output */
  dir: "in" | "out"
}

/** one picker row — the menu renders it, select() consumes the def */
export interface QuickAddItem {
  key: string
  def: NodeDef
  /** extra params merged into the instantiated node — a file hit from
   *  the `@` search carries its path here */
  params?: Record<string, unknown>
  /** the row came from the `@` file search — menu renders file chrome
   *  (icon + dir path) instead of the node category */
  fileType?: "file" | "directory"
  /** set when a connection drag spawned the menu: does this def have a
   *  dtype-compatible socket facing the drag? rankItems sorts these
   *  first; the menu dims the rest */
  wirable?: boolean
}

/** The slice of xyflow's FinalConnectionState dropFromHandle reads —
 * declared structurally so the model layer never imports the renderer
 * (same layering as ops/validate, which take Runbook, never RF types). */
export interface ConnectEnd {
  fromNode?: { id: string } | null
  fromHandle?: { id?: string | null; type?: string | null } | null
  toHandle?: unknown
}

/** Does this connection-end describe a quick-add gesture? It must have
 * STARTED on a real socket — a handle with an id (an idless handle
 * can't name a port, so no wire could be built and the node would land
 * looking "wired" when it isn't) — and ENDED on open canvas: landing on
 * ANY handle, valid OR refused, is a connect attempt, not an add. */
export function dropFromHandle(state: ConnectEnd): QuickAddFrom | null {
  if (!state.fromNode || state.toHandle) return null
  const portId = state.fromHandle?.id
  if (portId === null || portId === undefined || portId === "") return null
  return {
    nodeId: state.fromNode.id,
    portId: String(portId),
    dir: state.fromHandle?.type === "target" ? "in" : "out",
  }
}

/** dtype of the socket the drag started from — "any" when the port
 * can't be resolved (dropFromHandle guarantees an id, but the node may
 * have vanished mid-gesture; "any" keeps compatibility checks total). */
export function sourceDtype(model: Runbook, from: QuickAddFrom): string {
  const node = model.nodes.find((n) => n.id === from.nodeId)
  const port = node?.[from.dir === "out" ? "out" : "in"].find(
    (p) => p.id === from.portId
  )
  return port?.dtype ?? "any"
}

/** The socket on the NEW node to wire into: the first dtype-compatible
 * port facing the drag direction, else the first port of that
 * direction — an incompatible pick still wires (dtype mismatch is
 * advisory in this graph), only a def with zero ports that side stays
 * unconnected. */
export function bestSocket(
  from: QuickAddFrom,
  dtype: string,
  def: NodeDef
): PortSpec | null {
  const cands = from.dir === "out" ? def.in : def.out
  return cands.find((p) => compatible(dtype, p.dtype)) ?? cands[0] ?? null
}

/** The op batch a pick commits — add_node + add_edge in ONE batch so a
 * single undo undoes both halves atomically. `from` null ⇒ a bare
 * Shift+A spawn — no socket was dragged, so the node lands unwired by
 * definition. `wired` false ⇒ no edge was added (dragged pick with no
 * facing socket, or a bare spawn); the caller decides whether that's
 * worth a toast. */
export function quickAddOps(
  model: Runbook,
  from: QuickAddFrom | null,
  def: NodeDef,
  at: { x: number; y: number },
  newId: string,
  params?: Record<string, unknown>
): { ops: GraphOp[]; wired: boolean } {
  const node = { id: newId, ...instantiate(def, at) }
  if (params) node.params = { ...node.params, ...params }
  const ops: GraphOp[] = [{ op: "add_node", node }]
  const socket = from ? bestSocket(from, sourceDtype(model, from), def) : null
  if (from && socket) {
    ops.push(
      from.dir === "out"
        ? {
            op: "add_edge",
            from: joinRef(from.nodeId, from.portId),
            to: joinRef(newId, socket.id),
          }
        : {
            op: "add_edge",
            from: joinRef(newId, socket.id),
            to: joinRef(from.nodeId, from.portId),
          }
    )
  }
  return { ops, wired: socket !== null }
}

/** The menu's full list — system defs first (same grouping the Nodes
 * panel uses), then whatever custom defs the hook last fetched from
 * GET /api/orch/nodes. Keys dedupe across groups: registry refs are
 * already namespaced ("sys:…"/"custom:…"), so the key is the ref with a
 * group prefix only where it's missing. */
export function quickAddItems(custom: NodeDef[] = []): QuickAddItem[] {
  /* every registered def — the palette restricts to Data/Genomics/
   * Proteins tiles, but quick-add is a search surface: Files/Scripts/
   * I/O nodes must stay findable here. hidden defs (Gate, Router) are
   * the exception — disabled, not just un-tiled */
  return [
    ...SYSTEM_NODES.filter((d) => !d.hidden).map(
      (d): QuickAddItem => ({
        key: d.ref.startsWith("sys:") ? d.ref : `sys:${d.ref}`,
        def: d,
      })
    ),
    ...custom.map(
      (d): QuickAddItem => ({
        key: d.ref.startsWith("custom:") ? d.ref : `custom:${d.ref}`,
        def: d,
      })
    ),
  ]
}

/** Menu search — matches title, description, category, tags, and the
 * ref (so "fasta" finds the FASTA file node by ref too). Empty query
 * = all. A leading `@` switches the menu to file search — the node
 * filter never sees it. */
export function filterItems(
  items: QuickAddItem[],
  query: string
): QuickAddItem[] {
  const q = query.trim().toLowerCase()
  if (!q || q.startsWith("@")) return q.startsWith("@") ? [] : items
  return items.filter(
    (i) =>
      i.def.title.toLowerCase().includes(q) ||
      (i.def.description ?? "").toLowerCase().includes(q) ||
      i.def.category.toLowerCase().includes(q) ||
      i.def.ref.toLowerCase().includes(q) ||
      (i.def.tags ?? []).some((t) => t.toLowerCase().includes(q))
  )
}

/** Context-aware ranking — when the menu opened off a dragged socket,
 * defs with a dtype-compatible port facing the drag sort first and get
 * `wirable: true`; the menu dims the rest. Stable within each tier:
 * system defs keep their registry order, customs stay after. Bare
 * Shift+A spawns (from=null) never rank — nothing to be compatible
 * with. */
export function rankItems(
  items: QuickAddItem[],
  model: Runbook | undefined,
  from: QuickAddFrom | null
): QuickAddItem[] {
  if (!from || !model) return items
  const dtype = sourceDtype(model, from)
  const facing = (d: NodeDef) => (from.dir === "out" ? d.in : d.out)
  return items
    .map((i) => ({
      ...i,
      wirable: facing(i.def).some((p) => compatible(dtype, p.dtype)),
    }))
    .sort((a, b) => Number(b.wirable) - Number(a.wirable))
}

/** A file-search hit → a picker row. Files map to their typed
 * Every hit lands as a `sys:data:string` node carrying the path —
   * the same node an explorer file-drop creates; no per-extension
   * `sys:file:{ext}` defs. String outputs satisfy `file`/`string`
   * inputs, so the pick wires everywhere a path works. */
export function fileItem(hit: {
  path: string
  name: string
  type: string
}): QuickAddItem | null {
  const def = nodeDef("sys:data:string")
  if (!def) return null
  return {
    key: `file:${hit.path}`,
    def,
    params: { value: hit.path },
    fileType: hit.type === "directory" ? "directory" : "file",
  }
}
