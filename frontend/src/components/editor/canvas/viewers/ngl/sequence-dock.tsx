/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef } from "react"
import { Crosshair, EyeOff, Highlighter, RotateCcw, ScanLine, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { PANEL_WIDTH } from "./constants"
import { IconButton, OptionSelect } from "./fields"
import {
  inSelection,
  moveSelection,
  plural,
  rulerTicks,
  selectionCount,
  seqSeleString,
  type SeqKey,
} from "./model"
import type { NglController, SeqChain, ViewerItem } from "./types"

const KEYS: Record<string, SeqKey> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
}

function ChainRow({
  chain,
  item,
}: {
  chain: SeqChain
  item: ViewerItem
}) {
  const ticks = new Map(rulerTicks(chain.residues).map((t) => [t.index, t.resno]))
  return (
    <div className="flex w-max items-end" role="group" aria-label={`Chain ${chain.name || "unnamed"}`}>
      <span className="sticky left-0 z-10 mr-1 flex h-[26px] w-6 shrink-0 items-center justify-center rounded bg-muted font-mono text-micro font-semibold text-muted-foreground">
        {chain.name || "–"}
      </span>
      <div className="flex pt-3.5">
        {chain.residues.map((r, i) => {
          const selected = inSelection(item.seqSel, chain.name, r.resno)
          const tick = ticks.get(i)
          return (
            <span
              key={`${r.resno}-${i}`}
              role="option"
              aria-selected={selected}
              data-chain={chain.name}
              data-resno={r.resno}
              title={`${r.letter} ${r.resno}${chain.name ? `:${chain.name}` : ""}${r.contact ? " · near ligand" : ""}`}
              className={cn(
                "relative inline-flex h-[22px] w-4 cursor-pointer items-center justify-center rounded-[3px] font-mono text-xs select-none",
                selected
                  ? "bg-primary text-primary-foreground"
                  : "text-foreground/80 hover:bg-accent hover:text-foreground",
              )}
            >
              {tick != null && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute -top-3 left-1/2 -translate-x-1/2 font-mono text-micro text-muted-foreground tabular-nums"
                >
                  {tick}
                </span>
              )}
              {r.letter}
              {r.contact && (
                <i
                  aria-hidden
                  className="absolute bottom-px left-1/2 size-[3px] -translate-x-1/2 rounded-full bg-amber-500"
                />
              )}
            </span>
          )
        })}
      </div>
    </div>
  )
}

/** Residue strip for the active structure. Drag across residues (or
 *  focus the strip and use Arrow / Shift+Arrow / Home / End) to select
 *  a range, then act on it. Sits along the bottom of the scene; its
 *  right edge clears the drawer when that is open. */
export function SequenceDock({
  ctl,
  item,
  panelOpen,
  onClose,
}: {
  ctl: NglController
  item: ViewerItem
  panelOpen: boolean
  onClose: () => void
}) {
  const drag = useRef<{ chain: string; a: number } | null>(null)

  // a drag ends on any mouseup, even outside the strip
  useEffect(() => {
    const up = () => {
      drag.current = null
    }
    window.addEventListener("mouseup", up)
    return () => window.removeEventListener("mouseup", up)
  }, [])

  const cellOf = (t: EventTarget | null) => {
    const el = (t as HTMLElement | null)?.closest?.("[data-resno]") as HTMLElement | null
    return el ? { chain: el.dataset.chain ?? "", resno: Number(el.dataset.resno) } : null
  }

  const sel = item.seqSel
  const selChain = sel ? item.chains.find((c) => c.name === sel.chain) : undefined
  const count = selChain ? selectionCount(sel, selChain.residues) : 0
  const structureOptions = ctl.items
    .filter((it) => it.chains.length > 0)
    .map((it) => ({ value: String(it.key), label: it.name }))

  const actions: { label: string; hint: string; icon: typeof Crosshair; run: () => void }[] = [
    { label: "Isolate", hint: "Show only the selected residues", icon: ScanLine, run: () => ctl.seqIsolate(item) },
    { label: "Highlight", hint: "Mark the selection, keep everything visible", icon: Highlighter, run: () => ctl.seqHighlight(item) },
    { label: "Hide", hint: "Hide the selected residues", icon: EyeOff, run: () => ctl.seqHide(item) },
    { label: "Zoom", hint: "Center the view on the selection", icon: Crosshair, run: () => ctl.seqZoom(item) },
  ]

  return (
    <TooltipProvider delayDuration={300}>
      <section
        aria-label={`Sequence of ${item.name}`}
        className="nodrag nopan nowheel absolute bottom-2 left-2 z-20 flex max-h-[55%] flex-col rounded-lg border border-border bg-background/95 shadow-lg backdrop-blur"
        style={{ right: panelOpen ? `calc(${PANEL_WIDTH} + 0.5rem)` : "0.5rem" }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <header className="flex shrink-0 items-center gap-1.5 border-b border-border/70 px-2 py-1">
          {structureOptions.length > 1 ? (
            <div className="w-40 min-w-0">
              <OptionSelect
                ariaLabel="Structure shown in sequence"
                value={String(item.key)}
                options={structureOptions}
                onChange={(v) => ctl.setActive(Number(v))}
              />
            </div>
          ) : (
            <h2 className="min-w-0 truncate text-xs font-semibold" title={item.name}>
              {item.name}
            </h2>
          )}
          <span className="hidden shrink-0 text-caption text-muted-foreground sm:inline">
            {plural(item.chains.reduce((n, c) => n + c.residues.length, 0), "residue")}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {sel ? (
              <>
                <span
                  className="mr-1 rounded-md bg-primary/10 px-1.5 py-0.5 font-mono text-caption text-primary"
                  aria-live="polite"
                >
                  {seqSeleString(sel)} · {plural(count, "residue")}
                </span>
                {actions.map(({ label, hint, icon: Icon, run }) => (
                  <Tooltip key={label}>
                    <TooltipTrigger asChild>
                      <Button type="button" variant="ghost" size="xs" onClick={run} className="nodrag">
                        <Icon />
                        <span className="max-md:sr-only">{label}</span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">{hint}</TooltipContent>
                  </Tooltip>
                ))}
                <IconButton label="Reset isolate, highlights and selection" side="top" className="size-6" onClick={() => ctl.seqReset(item)}>
                  <RotateCcw />
                </IconButton>
              </>
            ) : (
              <span className="text-caption text-muted-foreground">
                Drag across residues to select
              </span>
            )}
            <IconButton label="Close sequence" side="top" className="size-6" onClick={onClose}>
              <X />
            </IconButton>
          </div>
        </header>

        <div
          role="listbox"
          aria-multiselectable
          aria-label="Residues. Use arrow keys to select, Shift to extend."
          tabIndex={0}
          className="min-h-0 flex-1 space-y-1 overflow-auto px-2 pt-1 pb-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          onMouseDown={(e) => {
            const c = cellOf(e.target)
            if (!c) return
            e.preventDefault()
            e.currentTarget.focus()
            drag.current = { chain: c.chain, a: c.resno }
            ctl.setSeqSel(item, { chain: c.chain, a: c.resno, b: c.resno })
          }}
          onMouseOver={(e) => {
            const d = drag.current
            const c = cellOf(e.target)
            if (d && c && c.chain === d.chain) {
              ctl.setSeqSel(item, { chain: d.chain, a: d.a, b: c.resno })
            }
          }}
          onKeyDown={(e) => {
            const key = KEYS[e.key]
            if (!key) {
              if (e.key === "Escape" && item.seqSel) {
                e.preventDefault()
                ctl.setSeqSel(item, null)
              }
              return
            }
            e.preventDefault()
            const chain = (selChain ?? item.chains[0])
            if (!chain) return
            ctl.setSeqSel(item, moveSelection(item.seqSel, chain.name, chain.residues, key, e.shiftKey))
          }}
        >
          {item.chains.map((ch) => (
            <ChainRow key={ch.name || "_"} chain={ch} item={item} />
          ))}
        </div>
      </section>
    </TooltipProvider>
  )
}
