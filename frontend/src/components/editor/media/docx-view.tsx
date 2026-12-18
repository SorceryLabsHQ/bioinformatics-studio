/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* DOCX viewer — docx-preview renders the OOXML package to styled HTML
 * inside a scrollable container. Read-only; the deck editor pattern
 * (structured model) would apply if we ever make docx editable. */

import { useEffect, useRef, useState } from "react"
import { renderAsync } from "docx-preview"
import { useWorkbench } from "@/lib/workbench"
import type { PaneTab } from "@/stores/panes"

function b64ToBuf(b64: string): ArrayBuffer {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

export function DocxView({ tab }: { tab: PaneTab }) {
  const buf = useWorkbench((s) => s.buffers[tab.id])
  const host = useRef<HTMLDivElement>(null)
  const [err, setErr] = useState("")

  useEffect(() => {
    const el = host.current
    if (!el || !buf) return
    el.innerHTML = ""
    setErr("")
    if (buf.encoding !== "base64" || !buf.content) {
      setErr(buf.encoding === "utf-8" ? "" : "couldn't read this .docx")
      return
    }
    let dead = false
    renderAsync(b64ToBuf(buf.content), el, undefined, {
      className: "docx-rendered",
      inWrapper: true,
      ignoreWidth: false,
      experimental: true,
      breakPages: true,
    }).catch((e) => {
      if (!dead)
        setErr(e instanceof Error ? e.message : "couldn't parse document")
    })
    return () => {
      dead = true
    }
  }, [buf])

  if (!buf) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Loading…
      </div>
    )
  }
  return (
    <div className="h-full overflow-auto bg-muted/40">
      {err && (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          {err}
        </div>
      )}
      <div ref={host} className="docx-host" />
      <style>{`
        .docx-host .docx-wrapper {
          background: transparent;
          padding: 24px 0;
        }
        .docx-host .docx-wrapper > section.docx {
          background: #fff;
          box-shadow: 0 8px 30px rgb(0 0 0 / 0.14);
          margin: 0 auto 24px;
        }
      `}</style>
    </div>
  )
}
