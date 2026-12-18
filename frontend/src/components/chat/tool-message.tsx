/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { ChevronRight, Wrench } from "lucide-react"
import { cn } from "@/lib/utils"
import { api, type AgentMessage } from "@/lib/api"
import { AttachmentViewer, type AttachmentPreview } from "./attachment-viewer"

/** A persisted `role:"tool"` row — the tool's output. Collapsed to a
 *  single line by default: these rows are JSON blobs (up to 20k chars
 *  backend-truncated) and rendering them as chat bubbles would bury
 *  the conversation under tool noise. Snapshot artifacts ride the
 *  row's meta.images — rendered as thumbnails in sequence so the
 *  timeline shows what the agent looked at, when. */
export function ToolMessage({ message }: { message: AgentMessage }) {
  const [open, setOpen] = useState(false)
  const [viewer, setViewer] = useState<AttachmentPreview | null>(null)
  const name = message.meta?.name ?? "tool"
  // error rows preview their message, not the raw {"ok":false,…} blob
  const preview = toolPreview(message.content)
  const images = message.meta?.images ?? []
  return (
    <div className="w-full rounded-md border border-border/60 bg-muted/20 text-micro">
      <button
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left hover:bg-muted/40"
      >
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 transition-transform",
            open && "rotate-90"
          )}
        />
        <Wrench className="h-3 w-3 shrink-0 text-muted-foreground" />
        <span className="truncate font-mono text-muted-foreground">
          {String(name)}
        </span>
        <span className="ml-auto truncate pl-2 text-muted-foreground/70">
          {preview}
        </span>
      </button>
      {open && (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all border-t border-border/60 px-2 py-1.5 text-muted-foreground">
          {message.content}
        </pre>
      )}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-border/60 px-2 py-1.5">
          {images.map((img, i) => (
            <figure key={i} className="flex flex-col items-center gap-0.5">
              <button
                type="button"
                aria-label={`preview ${img.caption ?? img.path ?? "snapshot"}`}
                className="cursor-zoom-in overflow-hidden rounded-md border border-border/60"
                onClick={() =>
                  setViewer({
                    kind: "image",
                    src: api.agentUploadUrl(String(img.path)),
                    name: img.caption ?? "snapshot.png",
                  })
                }
              >
                <img
                  src={api.agentUploadUrl(String(img.path))}
                  alt={img.caption ?? "snapshot"}
                  className="h-20 w-20 object-cover"
                />
              </button>
              {img.caption && (
                <figcaption className="max-w-20 truncate text-[8px] leading-tight text-muted-foreground">
                  {img.caption}
                </figcaption>
              )}
            </figure>
          ))}
        </div>
      )}
      <AttachmentViewer preview={viewer} onClose={() => setViewer(null)} />
    </div>
  )
}

/** collapsed preview — pull the error message out of the envelope
 *  when there is one; otherwise the raw content head */
function toolPreview(content: string): string {
  try {
    const r = JSON.parse(content) as {
      error?: { message?: string } | string
    }
    const e = r?.error
    if (e) {
      const msg = typeof e === "object" ? e.message : e
      if (msg) return msg.slice(0, 80)
    }
  } catch {
    /* truncated/non-JSON — fall through to raw */
  }
  return content.slice(0, 60)
}
