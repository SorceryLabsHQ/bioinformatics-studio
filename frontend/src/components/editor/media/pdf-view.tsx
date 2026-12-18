/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* PDF viewer — Chromium's built-in viewer (zoom/search/print/download
 * for free) pointed at an object URL built from the base64 buffer.
 * Read-only by design; PDF editing is a different problem. */

import { useEffect, useMemo } from "react"
import { useWorkbench } from "@/lib/workbench"
import type { PaneTab } from "@/stores/panes"

export function PdfView({ tab }: { tab: PaneTab }) {
  const buf = useWorkbench((s) => s.buffers[tab.id])

  const url = useMemo(() => {
    if (!buf || buf.encoding !== "base64" || !buf.content) return null
    const bin = atob(buf.content)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }))
  }, [buf?.content, buf?.encoding, buf])

  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url)
    },
    [url]
  )

  if (!buf) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Loading…
      </div>
    )
  }
  if (!url) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Couldn't read this PDF.
      </div>
    )
  }
  return (
    <iframe
      title={tab.title}
      src={url}
      className="h-full w-full border-0 bg-muted/40"
    />
  )
}
