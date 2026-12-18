/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* DiffView — Monaco side-by-side diff for a diff tab. Content lives in
 * a module map (ephemeral — diffs are review artifacts, not documents);
 * the persisted tab only carries labels. Left = what was on disk,
 * right = what was written. Read-only. */

import { useEffect, useRef } from "react"
import { FileDiff } from "lucide-react"
import {
  monaco,
  languageFor,
  defineSorceryTheme,
  sorceryThemeName,
} from "@/lib/monaco-setup"
import { useResolvedMode } from "@/lib/appearance"
import { diffContents } from "@/lib/diff-contents"
import type { PaneTab } from "@/stores/panes"

export function DiffView({ tab }: { tab: PaneTab }) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const mode = useResolvedMode()
  const content = diffContents.get(tab.id)

  useEffect(() => {
    if (!host.current) return
    const e = monaco.editor.createDiffEditor(host.current, {
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      minimap: { enabled: false },
      fontSize: 12.5,
      fontFamily: "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
      scrollBeyondLastLine: false,
    })
    editor.current = e
    return () => {
      e.dispose()
      editor.current = null
    }
  }, [])

  useEffect(() => {
    try {
      defineSorceryTheme(mode === "dark")
      monaco.editor.setTheme(sorceryThemeName(mode === "dark"))
    } catch {
      monaco.editor.setTheme(mode === "dark" ? "vs-dark" : "vs")
    }
  }, [mode])

  useEffect(() => {
    const e = editor.current
    if (!e || !content) return
    const lang = languageFor(content.path ?? "")
    const original = monaco.editor.createModel(content.original, lang)
    const modified = monaco.editor.createModel(content.modified, lang)
    e.setModel({ original, modified })
    return () => {
      original.dispose()
      modified.dispose()
    }
  }, [tab.id])

  if (!content)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
        <FileDiff className="h-5 w-5" />
        Diff content expired — it lives only in the session that made it
      </div>
    )

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-micro text-muted-foreground">
        <span className="flex-1 truncate">← {content.originalLabel}</span>
        <span className="flex-1 truncate text-right">
          {content.modifiedLabel} →
        </span>
      </div>
      <div ref={host} className="min-h-0 flex-1" />
    </div>
  )
}
