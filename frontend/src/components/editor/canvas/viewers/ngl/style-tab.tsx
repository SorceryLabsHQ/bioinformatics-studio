/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { ChevronRight, Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Slider } from "@/components/ui/slider"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"
import { SELE_REPRS, VIEWER_COLORS, VIEWER_REPRS, reprLabel } from "./constants"
import { LOOK_OPTIONS, isLook } from "./look"
import { Field, IconButton, OptionSelect, Section } from "./fields"
import type { NglController } from "./types"

/** Style tab — presets first: the Look tunes lighting/material for the
 *  whole scene, Representation and Color apply to every structure.
 *  Clip and custom highlights live under Advanced. */
export function StyleTab({ ctl }: { ctl: NglController }) {
  const [sele, setSele] = useState("")
  const [repr, setRepr] = useState("ball+stick")
  // Advanced opens itself once it has something to show — a set clip or
  // active highlights shouldn't hide behind a folded section
  const [advanced, setAdvanced] = useState(ctl.clip > 0 || ctl.customs.length > 0)
  const empty = ctl.items.length === 0

  const add = () => {
    if (ctl.addCustom(sele, repr)) setSele("")
  }

  return (
    <div className="space-y-4">
      <Section
        title="Scene"
        description="Applies to every structure; fine-tune one from the Scene tab."
      >
        <Field label="Look" hint="Lighting, fog and material at once.">
          <OptionSelect
            ariaLabel="Scene look"
            value={ctl.look}
            options={LOOK_OPTIONS}
            disabled={empty}
            onChange={(v) => { if (isLook(v)) ctl.setLook(v) }}
          />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Representation">
            <OptionSelect
              ariaLabel="Representation for all structures"
              value={ctl.globalRepr}
              options={VIEWER_REPRS}
              disabled={empty}
              onChange={ctl.applyReprAll}
            />
          </Field>
          <Field label="Color">
            <OptionSelect
              ariaLabel="Color for all structures"
              value={ctl.globalColor}
              options={VIEWER_COLORS}
              disabled={empty}
              onChange={ctl.applyColorAll}
            />
          </Field>
        </div>
      </Section>

      <Collapsible open={advanced} onOpenChange={setAdvanced}>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full items-center gap-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <ChevronRight
              className={cn("size-3.5 transition-transform", advanced && "rotate-90")}
            />
            Advanced
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-4 pt-3">
          <Section title="View">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span id="ngl-clip-label" className="text-caption font-medium text-muted-foreground">
                  Clip plane
                </span>
                <span className="font-mono text-caption tabular-nums text-muted-foreground">
                  {ctl.clip === 0 ? "off" : `${ctl.clip}%`}
                </span>
              </div>
              <Slider
                aria-labelledby="ngl-clip-label"
                min={0}
                max={90}
                step={1}
                value={[ctl.clip]}
                onValueChange={([v]) => ctl.setClip(v)}
                className="nodrag py-1"
              />
              <p className="text-caption text-muted-foreground">
                Slice into the structure from the front.
              </p>
            </div>
          </Section>

          <Section
            title="Highlight selection"
            description="Show part of every structure in a different style."
            action={
              ctl.customs.length > 1 ? (
                <Button variant="ghost" size="xs" onClick={ctl.clearCustoms}>
                  Clear all
                </Button>
              ) : undefined
            }
          >
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault()
                add()
              }}
            >
              <div className="grid grid-cols-[1fr_auto] items-end gap-1.5">
                <Field label="Selection" htmlFor="ngl-sele">
                  <Input
                    id="ngl-sele"
                    value={sele}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="e.g. 10-30:A or ligand"
                    onChange={(e) => setSele(e.target.value)}
                    className="h-7 font-mono text-xs md:text-xs"
                  />
                </Field>
                <Field label="Style" className="w-28">
                  <OptionSelect
                    ariaLabel="Highlight style"
                    value={repr}
                    options={SELE_REPRS}
                    onChange={setRepr}
                  />
                </Field>
              </div>
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                className="w-full"
                disabled={empty || sele.trim().length === 0}
              >
                <Plus />
                Highlight in all structures
              </Button>
            </form>

            {ctl.customs.length > 0 && (
              <ul className="space-y-1" aria-label="Active highlights">
                {ctl.customs.map((c) => (
                  <li
                    key={c.id}
                    className="flex items-center gap-1.5 rounded-md border border-border bg-card/60 py-0.5 pr-0.5 pl-2"
                  >
                    <code className="min-w-0 flex-1 truncate font-mono text-xs" title={c.sele}>
                      {c.sele}
                    </code>
                    <span className="shrink-0 text-caption text-muted-foreground">
                      {reprLabel(c.repr)}
                    </span>
                    <IconButton
                      label={`Remove highlight ${c.sele}`}
                      className="size-6"
                      onClick={() => ctl.removeCustom(c.id)}
                    >
                      <X />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
