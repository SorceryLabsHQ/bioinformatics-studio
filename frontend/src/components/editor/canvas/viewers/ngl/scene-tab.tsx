/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { Box, Loader2, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Field, Section } from "./fields"
import { StructureRow } from "./structure-row"
import type { NglController, ViewerItem } from "./types"

/** Scene tab — what is in the viewer: add a structure, then a compact
 *  row per structure. */
export function SceneTab({
  ctl,
  onShowSequence,
}: {
  ctl: NglController
  onShowSequence: (item: ViewerItem) => void
}) {
  const [pdb, setPdb] = useState("")

  const submit = async () => {
    if (await ctl.addPdb(pdb)) setPdb("")
  }

  return (
    <div className="space-y-4">
      <Section title="Add structure">
        <form
          className="flex items-end gap-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field label="PDB ID" htmlFor="ngl-pdb-id" className="flex-1">
            <Input
              id="ngl-pdb-id"
              value={pdb}
              maxLength={4}
              autoComplete="off"
              spellCheck={false}
              placeholder="e.g. 1CRN"
              onChange={(e) => setPdb(e.target.value)}
              className="h-7 font-mono text-xs uppercase md:text-xs"
            />
          </Field>
          <Button
            type="submit"
            size="sm"
            disabled={ctl.pdbLoading || pdb.trim().length === 0}
          >
            {ctl.pdbLoading ? <Loader2 className="animate-spin" /> : <Plus />}
            Add
          </Button>
        </form>
        <p className="text-caption text-muted-foreground">
          Fetched from the RCSB Protein Data Bank.
        </p>
      </Section>

      <Section
        title="Structures"
        description={ctl.items.length > 1 ? "Select one to drive the sequence view." : undefined}
      >
        {ctl.items.length === 0 ? (
          <div className="flex flex-col items-center gap-1 rounded-lg border border-dashed border-border py-6 text-center">
            <Box className="size-5 text-muted-foreground" />
            <p className="text-xs font-medium">No structures yet</p>
            <p className="text-caption text-muted-foreground">
              Add one by PDB ID above.
            </p>
          </div>
        ) : (
          <ul className="space-y-1.5" aria-label="Structures in scene">
            {ctl.items.map((it) => (
              <li key={it.key}>
                <StructureRow
                  item={it}
                  active={it.key === ctl.activeKey}
                  ctl={ctl}
                  onShowSequence={onShowSequence}
                />
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}
