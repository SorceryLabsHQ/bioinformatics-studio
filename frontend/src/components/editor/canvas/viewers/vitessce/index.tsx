/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { Check, ChevronsUpDown, ExternalLink, Loader2, Plus, Settings2, X } from "lucide-react"
import { apiBase, authToken } from "@/lib/api"
import { useResolvedMode } from "@/lib/appearance"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  appendLayoutItem,
  buildViewConfig,
  defaultLayout,
  HEATMAP_MAX_OBS,
  KNOWN_COMPONENTS,
  PALETTE,
  satisfies,
  type PrepareMeta,
} from "./view-config"
import {
  migrateViewState,
  type SpatialViewState,
} from "./view-state"

/* vitessce is a heavy chunk (MUI + deck.gl) — lazy like the other
 * viewers; it only loads when a spatial spec renders. */
const Vitessce = lazy(async () => {
  const m = await import("vitessce")
  return { default: m.Vitessce as React.ComponentType<Record<string, unknown>> }
})

export interface SpatialSpec {
  __spatial__?: boolean
  file?: string          // workspace-relative .h5ad
  ws?: string            // workspace folder id
  cluster_key?: string
  feature?: string
  color_by?: string
  convert?: string
  view_state?: unknown
  [key: string]: unknown
}

async function prepare(ws: string, spec: SpatialSpec): Promise<PrepareMeta> {
  const res = await fetch(
    `${apiBase()}/api/spatial/prepare?folder_id=${encodeURIComponent(ws)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken.get() ?? ""}`,
      },
      body: JSON.stringify({
        path: spec.file,
        convert: spec.convert === "obs_only" ? "obs_only" : "full",
      }),
    })
  if (!res.ok) {
    const t = await res.text().catch(() => "")
    let msg = t
    try { msg = JSON.parse(t).detail ?? t } catch { /* not JSON */ }
    throw new Error(res.status === 422 ? String(msg) : `prepare failed (${res.status}): ${String(msg).slice(0, 1200)}`)
  }
  return res.json()
}

const storeUrl = (cacheId: string) =>
  `${apiBase()}/api/spatial/s/${authToken.get() ?? ""}/${cacheId}/store.zarr`

function Field({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="grid gap-1.5">
      <Label className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </Label>
      {children}
    </div>
  )
}

function SelectField({
  label,
  value,
  autoLabel,
  options,
  onValue,
}: {
  label: string
  value: string | undefined
  /** omit the "auto" row entirely when undefined */
  autoLabel?: string
  options: string[]
  onValue: (v: string | undefined) => void
}) {
  return (
    <Field label={label}>
      <Select
        value={value ?? "__auto__"}
        onValueChange={(v) => onValue(v === "__auto__" ? undefined : v)}>
        <SelectTrigger className="nodrag h-7 w-full text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {autoLabel !== undefined &&
            <SelectItem value="__auto__">{autoLabel}</SelectItem>}
          {options.map((o) => (
            <SelectItem key={o} value={o}>{o}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

/* thousands of genes — a plain select can't take that; cmdk search the
 * same way the app's own command palette does */
function GeneCombobox({
  value,
  options,
  onValue,
}: {
  value: string | undefined
  options: string[]
  onValue: (v: string | undefined) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Field label="Gene">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline" role="combobox" aria-expanded={open}
            className="nodrag h-7 w-full justify-between px-2 text-xs font-normal">
            <span className="truncate">{value ?? "none"}</span>
            <ChevronsUpDown className="ml-2 size-3.5 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="w-[--radix-popover-trigger-width] p-0" align="start">
          <Command>
            <CommandInput placeholder="Search gene…" className="h-7 text-xs" />
            <CommandList>
              <CommandEmpty className="py-3 text-center text-xs">
                No matching gene.
              </CommandEmpty>
              <CommandGroup>
                <CommandItem
                  className="text-xs"
                  onSelect={() => { onValue(undefined); setOpen(false) }}>
                  <Check className={`mr-1.5 size-3.5 ${!value ? "opacity-100" : "opacity-0"}`} />
                  none
                </CommandItem>
                {options.map((g) => (
                  <CommandItem
                    key={g} value={g} className="text-xs"
                    onSelect={(v) => { onValue(v); setOpen(false) }}>
                    <Check className={`mr-1.5 size-3.5 ${value === g ? "opacity-100" : "opacity-0"}`} />
                    {g}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </Field>
  )
}

function SettingsBar({
  meta,
  st,
  onChange,
  onClose,
}: {
  meta: PrepareMeta
  st: SpatialViewState
  onChange: (s: SpatialViewState) => void
  onClose: () => void
}) {
  const set = (patch: Partial<SpatialViewState["dataset"]>) =>
    onChange({ ...st, dataset: { ...st.dataset, ...patch } })
  const categorical = Object.keys(meta.obs_keys)
    .filter((k) => meta.obs_keys[k] === "categorical")
  return (
    <div
      className="nodrag nopan nowheel absolute inset-y-2 right-2 z-30 flex w-72 flex-col overflow-hidden rounded-lg border border-border bg-card/95 shadow-xl backdrop-blur"
      onKeyDown={(e) => e.stopPropagation()}>
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-3">
        <h3 className="text-xs font-semibold">Spatial settings</h3>
        <Button variant="ghost" size="icon" className="size-6"
          onClick={onClose}>
          <X className="size-3.5" />
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="grid gap-4 p-3">
          {meta.bin_level && (
            <>
              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span className="uppercase tracking-wide">Source</span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                  {meta.bin_level.replace("square_", "")} · {meta.obs_count.toLocaleString()} bins
                </span>
              </div>
              <Separator />
            </>
          )}
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Data
          </div>
          <SelectField
            label="Cluster by"
            value={st.dataset.cluster_key}
            autoLabel="auto (graphclust)"
            options={categorical}
            onValue={(v) => set({ cluster_key: v })}
          />
          <GeneCombobox
            value={st.dataset.feature}
            options={meta.feature_names ?? []}
            onValue={(v) =>
              set({ feature: v, color_by: v ? "expression" : "cluster" })}
          />
          <SelectField
            label="Embedding"
            value={st.dataset.embedding}
            autoLabel="auto"
            options={meta.embeddings}
            onValue={(v) => set({ embedding: v })}
          />
          <SelectField
            label="Color by"
            value={st.dataset.color_by ?? "cluster"}
            options={["cluster", ...(st.dataset.feature ? ["expression"] : [])]}
            onValue={(v) => set({ color_by: v as "cluster" | "expression" })}
          />
          <Separator />
          <Button
            variant="outline" size="sm" className="w-full text-xs"
            onClick={() => onChange({ ...st, layout: null })}>
            Reset layout to default
          </Button>
        </div>
      </ScrollArea>
    </div>
  )
}

export function VitessceViewer({
  spec,
  height = "100%",
  ws,
}: {
  spec: SpatialSpec
  height?: string | number
  ws?: string
}) {
  const resolved = useResolvedMode()
  const folder = ws ?? (spec.ws as string) ?? ""
  const [meta, setMeta] = useState<PrepareMeta | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [st, setSt] = useState<SpatialViewState>(() => {
    const base = migrateViewState(spec.view_state, KNOWN_COMPONENTS)
    if (spec.cluster_key) base.dataset.cluster_key = String(spec.cluster_key)
    if (spec.feature) base.dataset.feature = String(spec.feature)
    if (spec.color_by === "cluster" || spec.color_by === "expression")
      base.dataset.color_by = spec.color_by
    return base
  })
  /* the layout the CONFIG is built from — moves only on user actions
   * (settings change / reset). Layout edits that come back from
   * Vitessce's onConfigChange update `st` for persistence but must not
   * rebuild the config, or Vitessce re-inits and fires again (loop). */
  const [seedLayout, setSeedLayout] = useState(st.layout)
  const applyUser = (n: SpatialViewState) => { setSt(n); setSeedLayout(n.layout) }
  const wrap = useRef<HTMLDivElement>(null)
  const [px, setPx] = useState(480)

  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const ro = new ResizeObserver(() => setPx(el.offsetHeight || 480))
    ro.observe(el)
    setPx(el.offsetHeight || 480)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    let dead = false
    setError(null)
    setMeta(null)
    if (!spec.file || !folder) {
      setError(!folder ? "no workspace bound to this node" : "no file wired to this viewer")
      return
    }
    prepare(folder, spec)
      .then((m) => { if (!dead) setMeta(m) })
      .catch((e) => { if (!dead) setError(e?.message || "prepare failed") })
    return () => { dead = true }
    // spec.file/convert define the conversion; settings don't retrigger it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder, spec.file, spec.convert])

  const config = useMemo(() => {
    if (!meta) return null
    /* absolute — Vitessce's loaders do `new URL(url)` and a bare /api
     * path throws Invalid URL */
    return buildViewConfig(meta, { ...st, layout: seedLayout },
      window.location.origin + storeUrl(meta.cache_id), spec.file ?? "spatial")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta, st.dataset, st.coordination, seedLayout, spec.file])

  /* active layout the config was seeded with — panels open from here */
  const curLayout = meta
    ? ((seedLayout?.length ? seedLayout : null)
        ?? (st.layout?.length ? st.layout : defaultLayout(meta)))
    : []
  const addPanel = (component: string, minW: number, minH: number) =>
    applyUser({ ...st, layout: appendLayoutItem(curLayout, component, minW, minH) })

  return (
    <div ref={wrap} className="relative min-h-0 w-full overflow-hidden rounded-md border border-border bg-black/5"
      style={{ height }}>
      {meta && (
        <div className="absolute left-2 top-2 z-40">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                title="Add panel"
                className="nodrag nopan nowheel flex items-center gap-1 rounded-md border border-border bg-background/90 px-2 py-1.5 text-[10px] text-muted-foreground shadow-sm hover:text-foreground">
                <Plus className="size-3.5" /> Panel
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-44">
              <DropdownMenuLabel className="text-[10px] text-muted-foreground">
                Add panel
              </DropdownMenuLabel>
              {PALETTE.map((p) => {
                const open = curLayout.some((i) => i.component === p.component)
                const ok = satisfies(meta, p.needs)
                const why = p.component === "heatmap" && !ok
                  ? `> ${(HEATMAP_MAX_OBS / 1000).toLocaleString()}k obs` : null
                return (
                  <DropdownMenuItem
                    key={p.component}
                    disabled={open || !ok}
                    className="text-xs"
                    onSelect={() => addPanel(p.component, p.minW, p.minH)}>
                    {p.label}
                    {open && <span className="ml-auto text-[9px] text-muted-foreground">open</span>}
                    {!ok && why && <span className="ml-auto text-[9px] text-muted-foreground">{why}</span>}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      <div className="absolute right-2 top-2 z-40 flex gap-1">
        {spec.file && folder && (
          <button
            title="Open in new window"
            className="nodrag nopan nowheel rounded-md border border-border bg-background/90 p-1.5 text-muted-foreground shadow-sm hover:text-foreground"
            onClick={() => {
              /* same standalone-window path as a tab's Move to New
               * Window — the .h5ad opens via the spatial file kind */
              const url = `${location.origin}/?file-ws=${encodeURIComponent(
                folder)}&file-path=${encodeURIComponent(spec.file ?? "")}`
              const api = (window as unknown as {
                electronAPI?: { openWindow?: (u: string) => void }
              }).electronAPI
              if (api?.openWindow) api.openWindow(url)
              else window.open(url, "_blank", "width=1200,height=800")
            }}>
            <ExternalLink className="size-3.5" />
          </button>
        )}
        <button
          title="Spatial settings"
          className="nodrag nopan nowheel rounded-md border border-border bg-background/90 p-1.5 text-muted-foreground shadow-sm hover:text-foreground"
          onClick={() => setSettingsOpen((v) => !v)}>
          <Settings2 className="size-3.5" />
        </button>
      </div>
      {meta == null && !error && (
        <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> preparing spatial data…
        </div>
      )}
      {error && (
        <div className="flex h-full items-center justify-center px-6 text-center text-xs text-destructive">
          {error}
        </div>
      )}
      {meta && config && (
        <Suspense fallback={
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> loading viewer…
          </div>
        }>
          <div className="vitessce-scope h-full">
            <Vitessce
              config={config}
              theme={resolved === "dark" ? "dark" : "light"}
              height={px}
              onConfigChange={(c: Record<string, unknown>) => {
                const layout = (c.layout as SpatialViewState["layout"])
                if (!layout) return
                setSt((s) => JSON.stringify(s.layout) === JSON.stringify(layout)
                  ? s : { ...s, layout })
                /* a ×-closed panel must stay closed on the next rebuild
                 * — rebuild the seed only when the component SET changed;
                 * drags/resizes keep the old seed (already applied live,
                 * and re-seeding those was the render-loop bug) */
                const comps = (l: SpatialViewState["layout"]) =>
                  (l ?? []).map((i) => i.component).sort().join(",")
                setSeedLayout((seed) =>
                  comps(seed ?? []) === comps(layout) ? seed : layout)
              }}
            />
          </div>
        </Suspense>
      )}
      {settingsOpen && meta && (
        <SettingsBar meta={meta} st={st}
          onChange={applyUser} onClose={() => setSettingsOpen(false)} />
      )}
    </div>
  )
}
