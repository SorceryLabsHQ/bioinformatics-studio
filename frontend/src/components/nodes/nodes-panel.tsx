/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Nodes panel — the palette of typed workflow nodes, split into
 * built-in system nodes and user/extension-provided custom nodes.
 * Rows drag onto a .runbook canvas as add_node ops (NODE_DRAG_MIME).
 *
 * The ⚙ button opens the node-pack dialog: upload a hub-format JSON
 * (array or {nodes:[...]}) → the backend statically recompiles every
 * node's handles against its declared metadata → the health report
 * shows per node → Install persists the healthy ones; they land here
 * under Custom Nodes, draggable like system nodes. */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react"
import {
  Boxes,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Filter,
  ListChecks,
  Loader2,
  MoreHorizontal,
  Puzzle,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Upload,
  X,
  XCircle,
} from "lucide-react"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { toast } from "sonner"
import { useUi } from "@/stores/ui"
import {
  api,
  ApiError,
  type CustomNodeEntry,
  type NodePackReport,
} from "@/lib/api"
import {
  systemGroups,
  type NodeDef,
} from "@/components/editor/canvas/model/registry"
import { setCustomNodes } from "@/components/editor/canvas/model/custom"
import { nodeIcon } from "@/components/editor/canvas/icons"
import {
  DATA_ACCENTS,
  CUSTOM_STRIPE,
  LANG_STRIPES,
  patternFor,
} from "@/components/editor/canvas/model/dtypes"
import { useNodePattern } from "@/lib/appearance"
import { NODE_DRAG_MIME } from "@/components/editor/canvas/store"

/* viewer tiles carry their own accents — same hexes as Bio's nodebar
 * (HiGlass violet / NGL orange); data tiles tint by dtype */
const VIEWER_ACCENTS: Record<string, { base: string; text: string }> = {
  "sys:view:higlass": { base: "#7c3aed", text: "#5b21b6" },
  "sys:view:ngl":     { base: "#ea580c", text: "#9a3412" },
}

function accentFor(def: NodeDef): { base: string; text: string } | null {
  if (def.ref.startsWith("sys:data:"))
    return DATA_ACCENTS[def.ref.slice("sys:data:".length)] ?? null
  if (VIEWER_ACCENTS[def.ref]) return VIEWER_ACCENTS[def.ref]
  /* def-declared stripe (Loop/Router) — same hex serves as the text
     tone; the tint background keeps it legible */
  if (def.stripe) return { base: def.stripe, text: def.stripe }
  return null
}

function NodeRow({ def }: { def: NodeDef }) {
  const Icon = nodeIcon(def.icon)
  const accent = accentFor(def)
  /* palette tiles wear the same header texture the canvas nodes do */
  const pattern = useNodePattern()
  return (
    <div
      draggable
      data-tour="nodes-tile"
      title={def.description ?? def.title}
      onDragStart={(e) => {
        e.dataTransfer.setData(NODE_DRAG_MIME, JSON.stringify({ ref: def.ref }))
        e.dataTransfer.effectAllowed = "copy"
      }}
      style={
        accent
          ? {
              borderColor: `${accent.base}33`,
              backgroundColor: `${accent.base}1a`,
              ...patternFor(pattern, `${accent.base}14`),
              color: accent.text,
            }
          : undefined
      }
      className={cn(
        "group flex w-full cursor-grab items-center gap-1.5 rounded p-2 text-left text-xs transition-all",
        accent
          ? "neo-node-tile border font-medium hover:shadow-md"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        "active:cursor-grabbing"
      )}
    >
      <Icon
        className={cn(
          "h-3.5 w-3.5 shrink-0",
          !accent && "text-muted-foreground group-hover:text-foreground"
        )}
        style={accent ? { color: accent.text } : undefined}
      />
      <span className="flex-1 truncate">{def.title}</span>
      {!accent && (
        <MoreHorizontal className="h-3.5 w-3.5 opacity-0 transition-opacity group-hover:opacity-60" />
      )}
    </div>
  )
}

function NodeGroup({
  group,
  defs,
  empty,
}: {
  group: string
  defs: NodeDef[]
  empty?: string
}) {
  const [open, setOpen] = useState(true)
  return (
    <div className="border-b border-border/60 bg-muted/30 last:border-b-0">
      <button
        className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-accent/50"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {group}
        </span>
        {open ? (
          <ChevronUp className="h-3 w-3 text-muted-foreground" />
        ) : (
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        )}
      </button>
      {open && (
        <div className="p-2 pt-0">
          {defs.length === 0 && empty ? (
            <div className="px-1 py-2 text-xs text-muted-foreground/60">
              {empty}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {defs.map((def) => (
                <NodeRow key={def.ref} def={def} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function NodeList({
  groups,
  empty,
}: {
  groups: { group: string; defs: NodeDef[] }[]
  empty?: string
}) {
  if (!groups.length && empty)
    return <div className="px-3 py-4 text-xs text-muted-foreground/60">{empty}</div>
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-3">
      {groups.map((g) => (
        <NodeGroup key={g.group} group={g.group} defs={g.defs} empty={empty} />
      ))}
    </div>
  )
}

/* ── custom nodes — flat vertical cards, no group collapsing ──────────── */

function CustomNodeRow({ node }: { node: CustomNodeEntry }) {
  const prefs = useUi((s) => s.nodebar)
  return (
    <div
      draggable
      title={node.description || node.title}
      onDragStart={(e) => {
        e.dataTransfer.setData(
          NODE_DRAG_MIME,
          JSON.stringify({ ref: node.ref || `custom:${node.node_id}` })
        )
        e.dataTransfer.effectAllowed = "copy"
      }}
      className="group flex w-full cursor-grab items-start gap-2 rounded-md border border-border/50 bg-card/60 px-2.5 py-2 text-left transition-colors hover:border-border hover:bg-accent/50 active:cursor-grabbing"
    >
      <Puzzle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground group-hover:text-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 text-xs font-medium leading-snug text-foreground line-clamp-2">
            {node.title}
          </span>
          {node.pack && (
            <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-medium text-primary/80">
              {node.pack}
            </span>
          )}
        </div>
        {prefs.showDescription && node.description && (
          <p className="mt-0.5 line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">
            {node.description}
          </p>
        )}
        {/* pack tags — the same pills the canvas card shows under its
         * description, so the tile previews the dropped node */}
        {prefs.showTags && Array.isArray(node.tags) && node.tags.length > 0 && (
          <div className="mt-1 flex flex-wrap justify-end gap-1">
            {node.tags
              .filter((t): t is string => typeof t === "string")
              .map((t) => (
                <span
                  key={t}
                  className="rounded border border-border/60 bg-muted px-1.5 py-px text-[9px] font-medium leading-3 text-muted-foreground"
                >
                  {t}
                </span>
              ))}
          </div>
        )}
        <div className="mt-1 flex items-center gap-1.5">
          {/* language badge wears the same stripe color the canvas
           * node's header gets — the tile previews the card */}
          <span
            className="rounded px-1 py-px font-mono text-[9px] uppercase tracking-wide"
            style={(() => {
              const c =
                LANG_STRIPES[(node.language ?? "").toLowerCase()] ??
                CUSTOM_STRIPE
              return { backgroundColor: `${c}1f`, color: c }
            })()}
          >
            {node.language}
          </span>
          <span className="truncate font-mono text-[9px] text-muted-foreground/70">
            {node.function_name}
          </span>
        </div>
      </div>
    </div>
  )
}

function CustomNodeList({
  nodes,
  empty,
}: {
  nodes: CustomNodeEntry[]
  empty?: string
}) {
  const groupByPack = useUi((s) => s.nodebar.groupByPack)
  if (!nodes.length)
    return (
      <div className="px-3 py-4 text-xs text-muted-foreground/60">{empty}</div>
    )
  const body = (list: CustomNodeEntry[]) =>
    list.map((n) => <CustomNodeRow key={n.node_id} node={n} />)
  if (!groupByPack)
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2 pb-3">
        {body(nodes)}
      </div>
    )
  /* group-by-pack pref — stable pack order (sorted), unpackaged last */
  const packs = new Map<string, CustomNodeEntry[]>()
  for (const n of nodes) {
    const p = n.pack || ""
    packs.set(p, [...(packs.get(p) ?? []), n])
  }
  const ordered = [...packs.entries()].sort(([a], [b]) =>
    !a ? 1 : !b ? -1 : a.localeCompare(b),
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2 pb-3">
      {ordered.map(([pack, list]) => (
        <div key={pack || "(none)"} className="mb-2 last:mb-0">
          <div className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            {pack || "unpackaged"}
          </div>
          <div className="flex flex-col gap-1.5">{body(list)}</div>
        </div>
      ))}
    </div>
  )
}

/* ── filters — every dimension is a real stored field on the node
 * entry (CustomNodeStore): language, kind, pack name, env binding.
 * An empty set means "no constraint" — ticking any value narrows the
 * list to matching entries (multi-select ORs within a dimension, ANDs
 * across them). Applies to the custom list; system defs only carry
 * kind/language so pack/env filters empty the system tab — truthful. */

interface NodeFilters {
  langs: Set<string>
  kinds: Set<string>
  packs: Set<string>
  tags: Set<string>
  envOnly: boolean
}

const emptyFilters = (): NodeFilters => ({
  langs: new Set(),
  kinds: new Set(),
  packs: new Set(),
  tags: new Set(),
  envOnly: false,
})

function filterCount(f: NodeFilters): number {
  return (
    f.langs.size + f.kinds.size + f.packs.size + f.tags.size +
    (f.envOnly ? 1 : 0)
  )
}

function matchesEntry(n: CustomNodeEntry, f: NodeFilters): boolean {
  if (f.langs.size && !f.langs.has(n.language)) return false
  if (f.kinds.size && !f.kinds.has(n.kind)) return false
  if (f.packs.size && !f.packs.has(n.pack)) return false
  /* tag check is OR-within — a node matching ANY ticked tag shows */
  if (f.tags.size && !(n.tags ?? []).some((t) => f.tags.has(t)))
    return false
  if (f.envOnly && !Object.keys(n.env ?? {}).length) return false
  return true
}

function matchesDef(d: NodeDef, f: NodeFilters): boolean {
  if (f.packs.size || f.envOnly) return false
  if (f.tags.size && !(d.tags ?? []).some((t) => f.tags.has(t)))
    return false
  if (f.langs.size && !f.langs.has(d.language ?? "")) return false
  if (f.kinds.size && !f.kinds.has(d.kind)) return false
  return true
}

function toggle(set: Set<string>, key: string, on: boolean): Set<string> {
  const next = new Set(set)
  if (on) next.add(key)
  else next.delete(key)
  return next
}

/* one checkbox group per dimension — options are DERIVED from the
 * installed list (nothing hardcoded: a julia node surfaces "julia",
 * a new pack or tag appears automatically) */
function CheckGroup({
  label,
  options,
  picked,
  onPick,
}: {
  label: string
  options: string[]
  picked: Set<string>
  onPick: (next: Set<string>) => void
}) {
  if (!options.length) return null
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      <div className="max-h-32 overflow-y-auto">
        {options.map((o) => (
          <DropdownMenuCheckboxItem
            key={o}
            checked={picked.has(o)}
            onCheckedChange={(on) => onPick(toggle(picked, o, !!on))}
            onSelect={(e) => e.preventDefault()}
          >
            {o.replace(/_/g, " ")}
          </DropdownMenuCheckboxItem>
        ))}
      </div>
    </>
  )
}

function FilterMenu({
  filters,
  onChange,
  options,
}: {
  filters: NodeFilters
  onChange: (f: NodeFilters) => void
  options: { langs: string[]; kinds: string[]; packs: string[]; tags: string[] }
}) {
  const active = filterCount(filters)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="filter nodes"
          title="Filter nodes by language, kind, pack, tag, env"
          className={cn(
            "relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
            active
              ? "border-primary/50 text-primary"
              : "border-border/60"
          )}
        >
          <Filter className="h-3.5 w-3.5" />
          {active > 0 && (
            <span className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] font-semibold text-primary-foreground">
              {active}
            </span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <CheckGroup
          label="Language"
          options={options.langs}
          picked={filters.langs}
          onPick={(langs) => onChange({ ...filters, langs })}
        />
        <CheckGroup
          label="Kind"
          options={options.kinds}
          picked={filters.kinds}
          onPick={(kinds) => onChange({ ...filters, kinds })}
        />
        <CheckGroup
          label="Pack"
          options={options.packs}
          picked={filters.packs}
          onPick={(packs) => onChange({ ...filters, packs })}
        />
        <CheckGroup
          label="Tag"
          options={options.tags}
          picked={filters.tags}
          onPick={(tags) => onChange({ ...filters, tags })}
        />
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={filters.envOnly}
          onCheckedChange={(on) =>
            onChange({ ...filters, envOnly: !!on })
          }
          onSelect={(e) => e.preventDefault()}
        >
          has env binding
        </DropdownMenuCheckboxItem>
        {active > 0 && (
          <>
            <DropdownMenuSeparator />
            <button
              type="button"
              className="w-full rounded-sm px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => onChange(emptyFilters())}
            >
              Clear {active} filter{active === 1 ? "" : "s"}
            </button>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/* active filters as removable chips under the search row — the badge
 * count alone hid WHAT was filtered; chips make the state legible and
 * one-click undoable */
function FilterChips({
  filters,
  onChange,
}: {
  filters: NodeFilters
  onChange: (f: NodeFilters) => void
}) {
  const chips: { label: string; clear: () => void }[] = [
    ...[...filters.langs].map((v) => ({
      label: `lang: ${v}`,
      clear: () => onChange({ ...filters, langs: toggle(filters.langs, v, false) }),
    })),
    ...[...filters.kinds].map((v) => ({
      label: v.replace(/_/g, " "),
      clear: () => onChange({ ...filters, kinds: toggle(filters.kinds, v, false) }),
    })),
    ...[...filters.packs].map((v) => ({
      label: `pack: ${v}`,
      clear: () => onChange({ ...filters, packs: toggle(filters.packs, v, false) }),
    })),
    ...[...filters.tags].map((v) => ({
      label: `#${v}`,
      clear: () => onChange({ ...filters, tags: toggle(filters.tags, v, false) }),
    })),
    ...(filters.envOnly
      ? [{ label: "has env", clear: () => onChange({ ...filters, envOnly: false }) }]
      : []),
  ]
  if (!chips.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1 px-2 pt-1.5">
      {chips.map((c) => (
        <button
          key={c.label}
          type="button"
          title="remove this filter"
          onClick={c.clear}
          className="flex items-center gap-0.5 rounded-full border border-primary/40 bg-primary/10 px-1.5 py-px text-[9px] font-medium text-primary transition-colors hover:bg-primary/20"
        >
          {c.label}
          <X className="h-2.5 w-2.5" />
        </button>
      ))}
    </div>
  )
}

/* ── node-pack dialog — Manage / Import / Settings tabs ─────────────── */

function PackDialog({
  nodes,
  onInstalled,
  onChanged,
}: {
  nodes: CustomNodeEntry[]
  onInstalled: (nodes: CustomNodeEntry[]) => void
  /** list changed without an install (batch delete) — refresh only */
  onChanged: (nodes: CustomNodeEntry[]) => void
}) {
  // opened from the NODES panel title — ui store so the trigger doesn't
  // have to live inside the tab row
  const open = useUi((s) => s.nodePackOpen)
  const setOpen = useUi((s) => s.setNodePackOpen)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="flex h-[80vh] max-w-3xl flex-col min-w-7xl">
        <DialogHeader>
          <DialogTitle>Node packs</DialogTitle>
          <DialogDescription>
            Manage installed nodes, import a pack JSON, or tune how the
            palette draws them.
          </DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="manage" className="flex min-h-0 flex-1 flex-col">
          <TabsList className="grid w-full shrink-0 grid-cols-3">
            <TabsTrigger value="manage" className="gap-1.5 text-xs">
              <ListChecks className="h-3.5 w-3.5" />
              Manage
            </TabsTrigger>
            <TabsTrigger value="import" className="gap-1.5 text-xs">
              <Upload className="h-3.5 w-3.5" />
              Import
            </TabsTrigger>
            <TabsTrigger value="settings" className="gap-1.5 text-xs">
              <Settings className="h-3.5 w-3.5" />
              Settings
            </TabsTrigger>
          </TabsList>
          <TabsContent value="manage" className="m-0 min-h-0 flex-1">
            <ManagePane nodes={nodes} onChanged={onChanged} />
          </TabsContent>
          <TabsContent value="import" className="m-0 min-h-0 flex-1">
            <ImportPane onInstalled={onInstalled} />
          </TabsContent>
          <TabsContent value="settings" className="m-0 min-h-0 flex-1">
            <NodebarSettingsPane />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}

/* ── manage tab — batch select + delete installed nodes ─────────────── */

function ManagePane({
  nodes,
  onChanged,
}: {
  nodes: CustomNodeEntry[]
  onChanged: (nodes: CustomNodeEntry[]) => void
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)

  const togglePick = (id: string, on: boolean) =>
    setPicked((s) => {
      const next = new Set(s)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  /* drop node ids deleted elsewhere — derived, never written back */
  const livePicked = new Set(
    nodes.filter((n) => picked.has(n.node_id)).map((n) => n.node_id),
  )
  const allPicked = nodes.length > 0 && livePicked.size === nodes.length

  const [report, setReport] = useState<NodePackReport | null>(null)
  const [checking, setChecking] = useState(false)

  /* Recompile — re-run the analyzer on every installed node's stored
   * source (params.code) and re-verify its handles. Backend endpoint;
   * result renders the same per-node health report Import shows. */
  async function recompile() {
    setChecking(true)
    try {
      setReport(await api.revalidateNodes())
    } catch (err) {
      toast.error(
        err instanceof ApiError ? err.message : "Recompile failed",
      )
    } finally {
      setChecking(false)
    }
  }

  async function remove() {
    if (!livePicked.size) return
    setBusy(true)
    const ids = [...livePicked]
    try {
      /* one batch request — ids already deleted elsewhere come back in
       * `missing` without failing the rest */
      const res = await api.deleteCustomNodes(ids)
      const { nodes: fresh } = await api.customNodes()
      setCustomNodes(fresh)
      onChanged(fresh)
      useUi.getState().bumpNodes()
      setPicked(new Set())
      if (res.missing.length)
        toast.warning(
          `${res.missing.length} node(s) were already gone — ${res.deleted} deleted`,
        )
      else toast.success(`${res.deleted} node(s) deleted`)
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Delete failed")
    } finally {
      setBusy(false)
    }
  }

  if (!nodes.length)
    return (
      <p className="py-10 text-center text-xs text-muted-foreground">
        No custom nodes installed — import a pack first.
      </p>
    )

  return (
    <div className="flex h-full min-h-0 flex-col pt-3">
      <div className="mb-2 flex shrink-0 items-center justify-between">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={allPicked}
            onChange={(e) =>
              setPicked(
                e.target.checked
                  ? new Set(nodes.map((n) => n.node_id))
                  : new Set(),
              )
            }
            aria-label="select all nodes"
            className="accent-primary"
          />
          {livePicked.size
            ? `${livePicked.size} selected`
            : `${nodes.length} nodes`}
        </label>
        <div className="flex items-center gap-1.5">
          {report && (
            <span
              className={cn(
                "mr-1 text-xs",
                report.ok ? "text-emerald-500" : "text-amber-500",
              )}
            >
              {report.healthy}/{report.total} healthy
            </span>
          )}
          <button
            className="flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium transition-colors hover:bg-accent disabled:opacity-40"
            disabled={checking || busy}
            onClick={() => void recompile()}
            title="Re-run validation on every installed node's stored source"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", checking && "animate-spin")}
            />
            {checking ? "Recompiling…" : "Recompile"}
          </button>
          <button
            className="flex h-7 items-center gap-1.5 rounded-md border border-destructive/40 px-2.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-40"
            disabled={!livePicked.size || busy}
            onClick={() => void remove()}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            Delete{livePicked.size ? ` ${livePicked.size}` : ""}
          </button>
        </div>
      </div>
      {report && !report.ok && (
        <div className="mb-2 max-h-36 shrink-0 overflow-y-auto rounded border border-destructive/30">
          <NodeReportRows report={report} />
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto rounded border border-border/60">
        {nodes.map((n) => (
          <label
            key={n.node_id}
            className={cn(
              "flex cursor-pointer items-center gap-2.5 border-b border-border/40 px-2.5 py-2 last:border-b-0 hover:bg-accent/50",
              livePicked.has(n.node_id) && "bg-destructive/5",
            )}
          >
            <input
              type="checkbox"
              checked={picked.has(n.node_id)}
              onChange={(e) => togglePick(n.node_id, e.target.checked)}
              aria-label={`select ${n.title}`}
              className="shrink-0 accent-primary"
            />
            <Puzzle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-xs font-medium">
              {n.title}
            </span>
            {n.pack && (
              <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-medium text-primary/80">
                {n.pack}
              </span>
            )}
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground/70">
              {n.function_name}
            </span>
          </label>
        ))}
      </div>
      <p className="mt-2 text-[10px] text-muted-foreground/70">
        Deleting a node removes it from the palette — canvas instances keep
        their config but lose their source.
      </p>
    </div>
  )
}

/* per-node health rows — shared by the Import report and Manage's
 * Recompile result: ✓/✗, issues, and the derived signature for ok rows */
function NodeReportRows({ report }: { report: NodePackReport }) {
  return (
    <>
      {report.nodes.map((n) => (
        <div
          key={n.node_id}
          className="flex items-start gap-2 border-b border-border/40 px-2.5 py-2 last:border-b-0"
        >
          {n.ok ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
          ) : (
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="truncate text-xs font-medium">{n.title}</span>
              <span className="truncate font-mono text-[10px] text-muted-foreground">
                {n.function_name}
              </span>
            </div>
            {n.issues.map((i, ix) => (
              <div key={ix} className="text-[10px] text-destructive/90">
                {i.message}
              </div>
            ))}
            {n.ok && n.derived && (
              <div className="truncate text-[10px] text-muted-foreground">
                ({n.derived.in.map((p) => p.name).join(", ")}) →{" "}
                {n.derived.out.map((p) => p.name).join(", ")}
              </div>
            )}
          </div>
        </div>
      ))}
    </>
  )
}

/* ── import tab — the original upload flow, verbatim ────────────────── */

function ImportPane({
  onInstalled,
}: {
  onInstalled: (nodes: CustomNodeEntry[]) => void
}) {
  const setOpen = useUi((s) => s.setNodePackOpen)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [fileName, setFileName] = useState("")
  const [report, setReport] = useState<NodePackReport | null>(null)
  const specs = useRef<unknown[] | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const packName = fileName.replace(/\.json$/i, "")

  async function pick(e: ChangeEvent<HTMLInputElement>) {
    setError("")
    setReport(null)
    specs.current = null
    const f = e.target.files?.[0]
    // same file re-picked fires no change event unless the input is
    // cleared — a retry after a failed parse would silently no-op
    e.target.value = ""
    if (!f) return
    setFileName(f.name)
    let raw: unknown
    try {
      raw = JSON.parse(await f.text())
    } catch {
      setError("not valid JSON")
      return
    }
    const nodes = Array.isArray(raw)
      ? raw
      : (raw as { nodes?: unknown[] })?.nodes
    if (!Array.isArray(nodes) || !nodes.length) {
      setError("expected a node list or {\"nodes\": [...]}")
      return
    }
    specs.current = nodes
    setBusy(true)
    try {
      // recompile-check happens on EVERY upload — the report is the
      // source of truth before anything is allowed into the palette
      setReport(await api.validateNodes(nodes, packName))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function install() {
    if (!specs.current) return
    setBusy(true)
    setError("")
    try {
      const res = await api.installNodes(specs.current, packName)
      const { nodes } = await api.customNodes()
      setCustomNodes(nodes)
      onInstalled(nodes)
      /* other palette consumers (quick-add, canvas registry) key off
       * nodesVersion — this panel updates itself via onInstalled but
       * they only refetch on the bump */
      useUi.getState().bumpNodes()
      setOpen(false)
      setReport(null)
      specs.current = null
      setFileName("")
      // the dialog is already closed — setError would write into a
      // hidden surface; surface skips as a toast instead
      if (res.skipped.length)
        toast.warning(`${res.skipped.length} node(s) skipped — unhealthy or already installed`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 pt-3">
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          Upload a pack JSON — every node is statically recompiled and its
          declared handles checked against the real signature. Only
          healthy nodes install.
        </p>
        <div className="flex items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => void pick(e)}
          />
          <button
            className="flex items-center gap-1.5 rounded border border-border px-2.5 py-1.5 text-xs hover:bg-accent"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
          >
            <Upload className="h-3.5 w-3.5" />
            {fileName || "Choose .json…"}
          </button>
          {report && (
            <span
              className={cn(
                "text-xs",
                report.ok ? "text-emerald-500" : "text-amber-500"
              )}
            >
              {report.healthy}/{report.total} healthy
            </span>
          )}
        </div>
        {error && <div className="text-xs text-destructive">{error}</div>}

        {report && (
          <div className="min-h-0 flex-1 overflow-y-auto rounded border border-border/60">
            <NodeReportRows report={report} />
          </div>
        )}

        <div className="flex justify-end">
          <button
            className="rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-40"
            disabled={!report || report.healthy === 0 || busy}
            onClick={() => void install()}
          >
            Install {report ? `${report.healthy} node${report.healthy === 1 ? "" : "s"}` : ""}
          </button>
        </div>
    </div>
  )
}

/* ── settings tab — palette display prefs (frontend-owned for now) ──── */

function NodebarSettingsPane() {
  const prefs = useUi((s) => s.nodebar)
  const set = useUi((s) => s.setNodebar)
  const rows: {
    key: keyof typeof prefs
    label: string
    hint: string
  }[] = [
    {
      key: "showDescription",
      label: "Descriptions",
      hint: "the two-line summary under each custom node's title — off for a compact list",
    },
    {
      key: "showTags",
      label: "Tags",
      hint: "pack tag pills under the description",
    },
    {
      key: "groupByPack",
      label: "Group by pack",
      hint: "pack headers in the custom list instead of one flat column",
    },
  ]
  return (
    <div className="flex flex-col gap-1 pt-3">
      {rows.map((r) => (
        <div
          key={r.key}
          className="flex items-center justify-between gap-4 rounded-md px-1 py-1.5"
        >
          <div className="min-w-0">
            <div className="text-xs font-medium">{r.label}</div>
            <div className="text-[10px] leading-relaxed text-muted-foreground">
              {r.hint}
            </div>
          </div>
          <Switch
            size="sm"
            checked={prefs[r.key]}
            onCheckedChange={(on) => set({ [r.key]: !!on })}
            aria-label={r.label}
          />
        </div>
      ))}
      <p className="mt-2 text-[10px] text-muted-foreground/70">
        Applies to the NODES sidebar immediately; saved to your settings.
      </p>
    </div>
  )
}

export function NodesPanel() {
  const [tab, setTab] = useState("system")
  const [customNodesList, setCustomNodesList] = useState<CustomNodeEntry[]>([])
  const [filters, setFilters] = useState<NodeFilters>(emptyFilters)
  const [query, setQuery] = useState("")
  /** null = not searching; a set = backend matches for `query` */
  const [searchResults, setSearchResults] = useState<CustomNodeEntry[] | null>(
    null
  )
  /** latest-wins guard — responses can land out of order */
  const searchSeq = useRef(0)
  /* bumps when a node is installed from outside the panel (the code
   * editor's "make node" flow) — reload so the palette shows it */
  const nodesVersion = useUi((s) => s.nodesVersion)

  // palette shows data types only — file/script/IO defs stay in the
  // registry so existing canvas nodes still resolve
  const load = useCallback(async () => {
    try {
      const { nodes } = await api.customNodes()
      setCustomNodes(nodes)
      setCustomNodesList(nodes)
    } catch {
      /* backend down / unauth — palette just shows system */
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, nodesVersion])

  /* custom-node search hits the backend — title, description, pack
   * tag, function_name, language, tags all match server-side.
   * Debounced; a dropped response keeps the previous result set. */
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setSearchResults(null)
      return
    }
    const seq = ++searchSeq.current
    const t = setTimeout(async () => {
      try {
        const { nodes } = await api.customNodes(q)
        // a slower earlier query mustn't overwrite a newer result
        if (seq === searchSeq.current) setSearchResults(nodes)
      } catch {
        /* backend down — keep showing the last result set */
      }
    }, 250)
    return () => clearTimeout(t)
  }, [query])

  const q = query.trim().toLowerCase()
  /* every filter dimension derives from the installed list — nothing
   * hardcoded, so a node with a novel language/kind/pack/tag is
   * filterable the moment it installs */
  const filterOptions = useMemo(() => {
    const langs = new Set<string>()
    const kinds = new Set<string>()
    const packs = new Set<string>()
    const tags = new Set<string>()
    for (const n of customNodesList) {
      if (n.language) langs.add(n.language)
      if (n.kind) kinds.add(n.kind)
      if (n.pack) packs.add(n.pack)
      for (const t of n.tags ?? []) if (t) tags.add(t)
    }
    return {
      langs: [...langs].sort(),
      kinds: [...kinds].sort(),
      packs: [...packs].sort(),
      tags: [...tags].sort(),
    }
  }, [customNodesList])
  /* a filtered value can vanish when its node uninstalls — prune
   * stale picks so they don't silently zero the list */
  const prunedFilters = useMemo(() => {
    const keep = (s: Set<string>, ok: string[]) =>
      new Set([...s].filter((v) => ok.includes(v)))
    return {
      ...filters,
      langs: keep(filters.langs, filterOptions.langs),
      kinds: keep(filters.kinds, filterOptions.kinds),
      packs: keep(filters.packs, filterOptions.packs),
      tags: keep(filters.tags, filterOptions.tags),
    }
  }, [filters, filterOptions])
  const filtering = filterCount(prunedFilters) > 0
  /* every system group — the domain partition (Data / Files / Scripts /
   * Genomics / Proteins / I/O) is the point of the palette, same as
   * Bio's nodebar sections */
  const sysGroups = systemGroups()
  const sysMatches = (d: NodeDef) =>
    d.title.toLowerCase().includes(q) ||
    (d.description ?? "").toLowerCase().includes(q) ||
    d.category.toLowerCase().includes(q) ||
    d.ref.toLowerCase().includes(q) ||
    (d.tags ?? []).some((t) => t.toLowerCase().includes(q))
  const filteredSys = sysGroups
    .map((g) => ({
      ...g,
      defs: g.defs.filter(
        (d) =>
          matchesDef(d, prunedFilters) &&
          (!q || sysMatches(d))
      ),
    }))
    .filter((g) => g.defs.length > 0)
  const visibleCustom = (searchResults ?? customNodesList).filter((n) =>
    matchesEntry(n, prunedFilters)
  )
  const searching = q.length > 0
  return (
    <Tabs
      value={tab}
      onValueChange={setTab}
      className="flex h-full min-h-0 flex-col"
    >
      <div className="flex shrink-0 items-center gap-1.5 px-2 pt-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search nodes…"
            aria-label="search nodes"
            className="h-7 w-full rounded-md border border-border/60 bg-background pl-7 pr-6 text-xs outline-none placeholder:text-muted-foreground/60 focus:ring-1 focus:ring-primary/50"
          />
          {query && (
            <button
              type="button"
              aria-label="clear search"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              onClick={() => setQuery("")}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <FilterMenu
          filters={prunedFilters}
          onChange={setFilters}
          options={filterOptions}
        />
      </div>
      <FilterChips filters={prunedFilters} onChange={setFilters} />
      <div className="shrink-0 px-2 pt-2">
        <TabsList className="grid h-8 w-full grid-cols-2">
          <TabsTrigger value="system" className="gap-1.5 text-xs">
            <Boxes className="h-3.5 w-3.5" />
            System Nodes
          </TabsTrigger>
          <TabsTrigger value="custom" className="gap-1.5 text-xs">
            <Puzzle className="h-3.5 w-3.5" />
            Custom Nodes
            {customNodesList.length > 0 && (
              <span className="rounded-full bg-primary/15 px-1.5 text-[10px]">
                {customNodesList.length}
              </span>
            )}
          </TabsTrigger>
        </TabsList>
      </div>
      <PackDialog
        nodes={customNodesList}
        onInstalled={(nodes) => {
          setCustomNodesList(nodes)
          setTab("custom")
        }}
        onChanged={setCustomNodesList}
      />
      <TabsContent value="system" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
        <NodeList
          groups={filteredSys}
          empty={
            searching || filtering
              ? `No system nodes match${searching ? ` "${query.trim()}"` : ""}${filtering ? " + filters" : ""}`
              : undefined
          }
        />
      </TabsContent>
      <TabsContent value="custom" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
        {(searching || filtering) && visibleCustom.length > 0 && (
          <div className="shrink-0 border-b border-border/40 px-3 py-1 text-[9px] text-muted-foreground/60">
            {visibleCustom.length} of {customNodesList.length} nodes
          </div>
        )}
        <CustomNodeList
          nodes={visibleCustom}
          empty={
            searching || filtering
              ? `No custom nodes match${searching ? ` "${query.trim()}"` : ""}${filtering ? " + filters" : ""}`
              : "No custom nodes yet — upload a pack with the ⚙ in the panel title."
          }
        />
      </TabsContent>
    </Tabs>
  )
}
