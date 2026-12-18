/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { AlignJustify, ChevronRight, Eye, EyeOff, Ellipsis, Trash2, ZoomIn } from "lucide-react"
import { cn } from "@/lib/utils"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ALL_LIGANDS, VIEWER_COLORS, VIEWER_REPRS } from "./constants"
import { INTERACTIONS, SITE_SURFACE_OPTIONS, isSiteSurface } from "./interactions"
import { Field, IconButton, OptionSelect } from "./fields"
import { plural } from "./model"
import type { NglController, ViewerItem } from "./types"

/* One structure in the scene. Collapsed it is a single 36px row —
 * visibility, name + size, zoom, overflow menu. The style / assembly /
 * binding-site options live behind the chevron, so a scene with several
 * structures stays scannable (progressive disclosure). */
export function StructureRow({
  item,
  active,
  ctl,
  onShowSequence,
}: {
  item: ViewerItem
  active: boolean
  ctl: NglController
  onShowSequence: (item: ViewerItem) => void
}) {
  const [open, setOpen] = useState(active)
  const residues = item.chains.reduce((n, c) => n + c.residues.length, 0)
  const meta = [
    item.chains.length ? plural(item.chains.length, "chain") : null,
    residues ? plural(residues, "residue") : null,
  ]
    .filter(Boolean)
    .join(" · ")

  const siteId = `site-${item.key}`

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-active={active || undefined}
      className={cn(
        "rounded-lg border bg-card/60 transition-colors",
        active ? "border-primary/50 bg-primary/5" : "border-border",
        !item.visible && "opacity-70",
      )}
    >
      <div className="flex items-center gap-0.5 p-1">
        <IconButton
          label={item.visible ? `Hide ${item.name}` : `Show ${item.name}`}
          aria-pressed={!item.visible}
          onClick={() => ctl.toggleVisible(item)}
        >
          {item.visible ? <Eye /> : <EyeOff />}
        </IconButton>

        <button
          type="button"
          onClick={() => ctl.setActive(item.key)}
          aria-current={active ? "true" : undefined}
          className="nodrag min-w-0 flex-1 rounded-md px-1 py-0.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span className="block truncate text-xs font-medium" title={item.name}>
            {item.name}
          </span>
          {meta && (
            <span className="block truncate text-caption text-muted-foreground">
              {meta}
            </span>
          )}
        </button>

        <IconButton label={`Zoom to ${item.name}`} onClick={() => ctl.zoomTo(item)}>
          <ZoomIn />
        </IconButton>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label={`More actions for ${item.name}`}>
              <Ellipsis />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="nodrag w-48">
            {item.chains.length > 0 && (
              <DropdownMenuItem
                className="gap-2 text-xs"
                onClick={() => onShowSequence(item)}
              >
                <AlignJustify className="size-3.5" />
                Show sequence
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="gap-2 text-xs text-destructive focus:text-destructive"
              onClick={() => ctl.removeItem(item)}
            >
              <Trash2 className="size-3.5" />
              Remove from scene
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <CollapsibleTrigger asChild>
          <IconButton label={open ? `Hide options for ${item.name}` : `Show options for ${item.name}`}>
            <ChevronRight className={cn("transition-transform", open && "rotate-90")} />
          </IconButton>
        </CollapsibleTrigger>
      </div>

      <CollapsibleContent>
        <div className="space-y-2.5 border-t border-border/70 p-2.5">
          <div className="grid grid-cols-2 gap-2">
            <Field label="Representation">
              <OptionSelect
                ariaLabel={`Representation for ${item.name}`}
                value={item.representation}
                options={VIEWER_REPRS}
                onChange={(v) => ctl.setRepresentation(item, v)}
              />
            </Field>
            <Field label="Color">
              <OptionSelect
                ariaLabel={`Color for ${item.name}`}
                value={item.colorScheme}
                options={VIEWER_COLORS}
                onChange={(v) => ctl.setColor(item, v)}
              />
            </Field>
          </div>

          {item.assemblies.length > 1 && (
            <Field label="Biological assembly">
              <OptionSelect
                ariaLabel={`Biological assembly for ${item.name}`}
                value={item.assembly}
                options={item.assemblies.map((a) => ({
                  value: a,
                  label: a === "AU" ? "Asymmetric unit" : `Assembly ${a}`,
                }))}
                onChange={(v) => ctl.setAssembly(item, v)}
              />
            </Field>
          )}

          <div className="space-y-1.5">
            {item.compounds.length > 0 && (
              <Field label="Ligand">
                <OptionSelect
                  ariaLabel={`Ligand for ${item.name}`}
                  value={item.siteCompound || ALL_LIGANDS}
                  options={[
                    { value: ALL_LIGANDS, label: `All ligands (${item.compounds.length})` },
                    ...item.compounds.map((c) => ({ value: c.sele, label: c.label })),
                  ]}
                  onChange={(v) =>
                    ctl.setSiteCompound(item, v === ALL_LIGANDS ? "" : v)
                  }
                />
              </Field>
            )}
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={siteId} className="text-xs font-normal">
                Show binding site
              </Label>
              <Switch
                id={siteId}
                size="sm"
                checked={item.sitesOn}
                disabled={item.compounds.length === 0 && !item.sitesOn}
                onCheckedChange={() => ctl.toggleSites(item)}
              />
            </div>
            {item.compounds.length === 0 && !item.sitesOn && (
              <p className="text-caption text-muted-foreground">
                No ligands detected in this structure.
              </p>
            )}
            {item.sitesOn && (
              <div className="space-y-1.5">
                <Field label="Pocket surface">
                  <OptionSelect
                    ariaLabel={`Pocket surface for ${item.name}`}
                    value={item.siteSurface}
                    options={SITE_SURFACE_OPTIONS}
                    onChange={(v) => { if (isSiteSurface(v)) ctl.setSiteSurface(item, v) }}
                  />
                </Field>
                <p className="text-caption font-medium text-muted-foreground">
                  Interactions
                </p>
                <ul
                  className="grid grid-cols-2 gap-x-2 gap-y-1"
                  aria-label={`Interaction types for ${item.name}`}
                >
                  {INTERACTIONS.map((t) => (
                    <li key={t.key} className="flex items-center gap-1.5">
                      <span
                        className="size-2 shrink-0 rounded-full border border-border/60"
                        style={{ backgroundColor: t.color }}
                      />
                      <Label
                        htmlFor={`${siteId}-${t.key}`}
                        className="min-w-0 flex-1 truncate text-caption font-normal"
                      >
                        {t.label}
                      </Label>
                      <Switch
                        id={`${siteId}-${t.key}`}
                        size="sm"
                        checked={item.siteTypes.includes(t.key)}
                        onCheckedChange={() => ctl.toggleSiteType(item, t.key)}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
