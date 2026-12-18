/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { Suspense, lazy, useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { parseDelimited } from "@/lib/textfile"
import { Markdown } from "./markdown"

/* the NGL viewer is a heavy, lazily-chunked module — keep it out of
 *  the chat bundle and load it only when a structure is previewed */
const NGLViewer = lazy(() =>
  import("@/components/editor/canvas/viewers/ngl-viewer").then((m) => ({
    default: m.NGLViewer,
  }))
)

export type AttachmentPreview = {
  src: string
  name: string
  /** "image" → <img>; "pdf" → built-in pdf viewer in an iframe;
   *  "mol" → the NGL 3D viewer; "text" → fetched and shown as raw
   *  text, or rendered markdown for .md/.markdown
   *  (Electron needs webPreferences.plugins for pdf only) */
  kind: "image" | "pdf" | "mol" | "text"
  /** ngl loader ext for kind "mol" — from lib/mol's molExtFor */
  ext?: string
}

/** Delimited files render as a real table — header row pinned,
 *  capped at 500 rows / 24 cols for the preview. */
function TablePreview({ text }: { text: string }) {
  const rows = parseDelimited(text.slice(0, 500_000))
  const header = rows[0] ?? []
  const body = rows.slice(1, 501)
  return (
    <div>
      <p className="mb-2 text-[10px] text-muted-foreground">
        {rows.length - 1} rows × {header.length} columns
        {rows.length - 1 > body.length && ` — showing first ${body.length}`}
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            {header.slice(0, 24).map((h, i) => (
              <TableHead key={i} className="text-[10px] font-semibold">
                {h}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {body.map((r, i) => (
            <TableRow key={i}>
              {header.slice(0, 24).map((_, j) => (
                <TableCell
                  key={j}
                  className="whitespace-nowrap py-0.5 text-[10px]"
                >
                  {r[j] ?? ""}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

/** Fetches a text file (objectURL or tokened raw url) and displays
 *  it — rendered markdown for .md, mono <pre> for everything else. */
function TextPreview({ src, name }: { src: string; name: string }) {
  const [body, setBody] = useState<{ text?: string; err?: string }>({})
  useEffect(() => {
    let live = true
    fetch(src)
      .then((r) => (r.ok ? r.text() : Promise.reject(`HTTP ${r.status}`)))
      .then((text) => live && setBody({ text }))
      .catch((e) => live && setBody({ err: String(e) }))
    return () => {
      live = false
    }
  }, [src])
  const md = /\.(md|markdown|qmd|rmd)$/i.test(name)
  const table = !md && /\.(csv|tsv)$/i.test(name)
  return (
    <div className="h-[80vh] w-[72vw] overflow-auto rounded-lg bg-muted/30 p-4">
      {body.err ? (
        <p className="text-sm text-destructive">
          couldn't load preview — {body.err}
        </p>
      ) : body.text === undefined ? (
        <div className="flex h-full items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : table ? (
        <TablePreview text={body.text} />
      ) : md ? (
        <Markdown text={body.text} />
      ) : (
        <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed">
          {body.text.slice(0, 500_000)}
        </pre>
      )}
    </div>
  )
}

/** Click-to-zoom viewer for attachment thumbnails — chips stay tiny
 *  in the transcript/composer; this shows the full file. `preview ===
 *  null` keeps the dialog closed. */
export function AttachmentViewer({
  preview,
  onClose,
}: {
  preview: AttachmentPreview | null
  onClose: () => void
}) {
  return (
    <Dialog open={preview !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="w-auto max-w-[92vw] gap-0 p-1 sm:max-w-[92vw]"
        showCloseButton
      >
        <DialogTitle className="sr-only">{preview?.name ?? "attachment"}</DialogTitle>
        {preview?.kind === "pdf" ? (
          <iframe
            src={preview.src}
            title={preview.name}
            className="h-[85vh] w-[80vw] rounded-lg bg-white"
          />
        ) : preview?.kind === "mol" ? (
          <div className="h-[80vh] w-[80vw] overflow-hidden rounded-lg bg-black">
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center">
                  <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                </div>
              }
            >
              <NGLViewer
                spec={{
                  file_url: preview.src,
                  file_type: preview.ext ?? "pdb",
                }}
                height="100%"
              />
            </Suspense>
          </div>
        ) : preview?.kind === "text" ? (
          /* keyed by src — switching files remounts the fetch state */
          <TextPreview key={preview.src} src={preview.src} name={preview.name} />
        ) : preview ? (
          <img
            src={preview.src}
            alt={preview.name}
            className="max-h-[85vh] max-w-[90vw] rounded-lg object-contain"
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
