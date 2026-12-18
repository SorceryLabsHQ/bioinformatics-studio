/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The real ketcher-react embed — only loaded via React.lazy from
 * KetcherFields (the bundle is several MB incl. the Indigo WASM).
 * Client-only by construction: this app is a Vite SPA, no SSR.
 *
 * Owns the Ketcher lifecycle: init → restore `struct` → subscribe
 * 'change' → debounced auto-export → onExport(value, struct). The
 * outer component decides how often to write params. */

import { useEffect, useMemo, useRef } from "react"
import "ketcher-react/dist/index.css"
import { Editor } from "ketcher-react"
import { StandaloneStructServiceProvider } from "ketcher-standalone"
import type { Ketcher } from "ketcher-core"
import { toast } from "sonner"

const FORMATS: { id: string; run: (k: Ketcher) => Promise<string> }[] = [
  { id: "smiles", run: (k) => k.getSmiles() },
  { id: "smiles-ext", run: (k) => k.getExtendedSmiles() },
  { id: "smarts", run: (k) => k.getSmarts() },
  { id: "molfile", run: (k) => k.getMolfile("v2000") },
  { id: "molfile-v3000", run: (k) => k.getMolfile("v3000") },
  { id: "rxn", run: (k) => k.getRxn("v2000") },
  { id: "rxn-v3000", run: (k) => k.getRxn("v3000") },
  { id: "sdf", run: (k) => k.getSdf("v2000") },
  { id: "inchi", run: (k) => k.getInchi() },
  { id: "inchikey", run: (k) => k.getInChIKey() },
  { id: "cml", run: (k) => k.getCml() },
  { id: "cdxml", run: (k) => k.getCDXml() },
  { id: "ket", run: (k) => k.getKet() },
  { id: "fasta", run: (k) => k.getFasta() },
  { id: "sequence", run: (k) => k.getSequence("1-letter") },
]

async function exportAs(k: Ketcher, format: string): Promise<string> {
  const f = FORMATS.find((x) => x.id === format) ?? FORMATS[0]
  return (await f.run(k)) ?? ""
}

/* the sketch's restorable form — molfile/rxn/ket, whichever parses */
async function captureStruct(k: Ketcher): Promise<string> {
  for (const grab of [
    () => k.getMolfile("v2000"),
    () => k.getRxn("v2000"),
    () => k.getKet(),
  ]) {
    try {
      const s = await grab()
      if (s?.trim()) return s
    } catch {
      /* try the next representation */
    }
  }
  return ""
}

export default function KetcherInner({
  struct,
  format,
  onExport,
}: {
  /** persisted molfile/ket — restores the sketch on mount */
  struct: string
  /** export encoding — change re-exports the sketch */
  format: string
  /** (value, struct) once the drawing settles */
  onExport: (value: string, struct: string) => void
}) {
  const provider = useMemo(() => new StandaloneStructServiceProvider(), [])
  const ketcher = useRef<Ketcher | null>(null)
  /* latest callbacks so the subscribe closure never goes stale */
  const live = useRef({ format, onExport })
  live.current = { format, onExport }

  const doExport = async () => {
    const k = ketcher.current
    if (!k) return
    try {
      const value = await exportAs(k, live.current.format)
      live.current.onExport(value, await captureStruct(k))
    } catch {
      /* a failed export (e.g. RXN picked for a bare molecule) reports
       * as an empty value — downstream never sees a stale structure */
      live.current.onExport("", "")
    }
  }
  const doExportRef = useRef(doExport)
  doExportRef.current = doExport

  /* sketch strokes burst — collapse them into one export+param write
   * once the drawing settles */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const debounced = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void doExportRef.current(), 700)
  }
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    []
  )

  /* format change → re-export once */
  useEffect(() => {
    if (ketcher.current) void doExportRef.current()
  }, [format])

  return (
    <Editor
      staticResourcesUrl="/"
      structServiceProvider={provider}
      onInit={(k) => {
        ketcher.current = k
        if (struct.trim())
          k.setMolecule(struct).catch(() =>
            toast.error("Could not restore the saved sketch")
          )
        try {
          k.editor.subscribe("change", debounced)
        } catch {
          /* older builds lack subscribe — format switch still exports */
        }
      }}
      errorHandler={(msg: string) => toast.error(msg)}
    />
  )
}
