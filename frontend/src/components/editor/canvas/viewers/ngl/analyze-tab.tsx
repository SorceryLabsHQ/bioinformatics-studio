/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { Download, GitMerge, Loader2, ScanSearch, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Field, IconButton, OptionSelect, Section } from "./fields"
import { measureArity, type MeasureKind } from "./measure"
import { plural } from "./model"
import type { NglController } from "./types"

const KIND_OPTIONS: { value: MeasureKind; label: string }[] = [
  { value: "distance", label: "Distance" },
  { value: "angle", label: "Angle" },
  { value: "dihedral", label: "Dihedral" },
]

const KIND_LABEL: Record<MeasureKind, string> = {
  distance: "Distance",
  angle: "Angle",
  dihedral: "Dihedral",
}

/** Analyze tab — questions asked of the scene: measure, superpose,
 *  find interfaces. Each is its own titled section. */
export function AnalyzeTab({ ctl }: { ctl: NglController }) {
  const [alignA, setAlignA] = useState("")
  const [alignB, setAlignB] = useState("")
  const [seqGuided, setSeqGuided] = useState(true)

  const options = ctl.items.map((it) => ({ value: String(it.key), label: it.name }))
  const canSuperpose = ctl.items.length >= 2
  const ready = alignA !== "" && alignB !== "" && alignA !== alignB

  return (
    <div className="space-y-4">
      <Section title="Measure" description="Distance, angle or dihedral between picked atoms.">
        <div className="grid grid-cols-[1fr_auto] items-center gap-2">
          <Field label="Measure">
            <OptionSelect
              ariaLabel="Measurement kind"
              value={ctl.measureKind}
              options={KIND_OPTIONS}
              onChange={(v) => ctl.setMeasureKind(v as MeasureKind)}
            />
          </Field>
          <div className="flex items-center gap-2 pt-3.5">
            <Label htmlFor="ngl-measure" className="text-xs font-normal">
              Measure mode
            </Label>
            <Switch
              id="ngl-measure"
              size="sm"
              checked={ctl.measureOn}
              onCheckedChange={ctl.toggleMeasure}
            />
          </div>
        </div>
        {ctl.measureOn && (
          <p className="text-caption text-muted-foreground">
            Click {measureArity(ctl.measureKind)} atoms in the scene.
          </p>
        )}
        {ctl.measurements.length > 0 && (
          <ul className="space-y-1" aria-label="Measurements">
            {ctl.measurements.map((m) => (
              <li
                key={m.id}
                className="flex items-center gap-2 rounded-md border border-border bg-card/60 px-2 py-1"
              >
                <span className="min-w-0 flex-1 truncate text-caption">
                  {KIND_LABEL[m.kind]} · {m.item.name} · atoms{" "}
                  {m.atoms.join("–")}
                </span>
                <IconButton
                  label={`Delete ${KIND_LABEL[m.kind].toLowerCase()} ${m.atoms.join("-")}`}
                  side="left"
                  onClick={() => ctl.removeMeasurement(m.id)}
                >
                  <X />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
        {ctl.measurementCount > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={ctl.clearMeasurements}
          >
            Clear {plural(ctl.measurementCount, "measurement")}
          </Button>
        )}
      </Section>

      <Section
        title="Superpose"
        description="Align one structure onto another (Cα)."
      >
        {canSuperpose ? (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Move">
                <OptionSelect
                  ariaLabel="Structure to move"
                  placeholder="Choose…"
                  value={alignA}
                  options={options}
                  onChange={setAlignA}
                />
              </Field>
              <Field label="Onto">
                <OptionSelect
                  ariaLabel="Reference structure"
                  placeholder="Choose…"
                  value={alignB}
                  options={options}
                  onChange={setAlignB}
                />
              </Field>
            </div>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="ngl-seq-guided" className="text-xs font-normal">
                Sequence-guided (homologs)
              </Label>
              <Switch
                id="ngl-seq-guided"
                size="sm"
                checked={seqGuided}
                onCheckedChange={setSeqGuided}
              />
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="w-full"
              disabled={!ready}
              onClick={() => ctl.superpose(alignA, alignB, seqGuided)}
            >
              <GitMerge />
              Superpose
            </Button>
          </div>
        ) : (
          <p className="rounded-lg border border-dashed border-border px-3 py-3 text-caption text-muted-foreground">
            Add a second structure to superpose.
          </p>
        )}
      </Section>

      <Section
        title="Interfaces"
        description="Contacts within 4.5 Å between structures and chains."
        action={
          ctl.interfaces.length > 0 ? (
            <Button variant="ghost" size="xs" onClick={ctl.exportInterfacesCsv}>
              <Download />
              CSV
            </Button>
          ) : undefined
        }
      >
        <Button
          size="sm"
          variant="secondary"
          className="w-full"
          disabled={ctl.finding || ctl.items.length === 0}
          onClick={ctl.findInterfaces}
        >
          {ctl.finding ? <Loader2 className="animate-spin" /> : <ScanSearch />}
          {ctl.finding ? "Detecting…" : "Find interfaces"}
        </Button>

        {ctl.interfacesSearched && ctl.interfaces.length === 0 && !ctl.finding && (
          <p className="text-caption text-muted-foreground">
            No interfaces found within 4.5 Å.
          </p>
        )}

        {ctl.interfaces.length > 0 && (
          <ul className="space-y-1.5" aria-label="Detected interfaces">
            {ctl.interfaces.map((hit) => {
              const name = `${hit.aLabel} ↔ ${hit.bLabel}`
              return (
                <li
                  key={hit.id}
                  className="flex items-center gap-2 rounded-lg border border-border bg-card/60 p-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium" title={name}>
                      {name}
                    </p>
                    <p className="text-caption text-muted-foreground">
                      {hit.aCount}+{hit.bCount} atoms · min {hit.minDist.toFixed(1)} Å
                    </p>
                  </div>
                  <Switch
                    size="sm"
                    aria-label={`Show interface ${name}`}
                    checked={hit.shown}
                    onCheckedChange={() => ctl.toggleInterface(hit)}
                  />
                </li>
              )
            })}
          </ul>
        )}
      </Section>
    </div>
  )
}
