/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* "View code" dialog — a drawn mini node card on the
 * left (typed port dots, function +
 * language badges), the metadata beside it, and the source in a
 * read-only Monaco editor below — real syntax highlighting in the
 * app's theme. Pure viewer: the canvas stays the only editor. */

import { useEffect, useRef, useState } from "react"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { codeFontSpec, useCodeFont, useResolvedMode } from "@/lib/appearance"
import { cn } from "@/lib/utils"
import { NodePreview } from "./node-preview"
import type { NodeDef } from "./model/registry"
import type { RunbookNode } from "./model/types"

/** ref → monaco language id: sys:script:python → python, r → r,
 *  bash → shell; anything else renders as plain text. */
function langOf(ref: string): string {
  const lang = ref.startsWith("sys:script:") ? ref.split(":")[2] : ""
  return (
    { python: "python", r: "r", bash: "shell", shell: "shell" }[lang] ??
    "plaintext"
  )
}

function MetaRow({ k, v, mono }: { k: string; v?: string; mono?: boolean }) {
  if (!v) return null
  return (
    <div className="flex items-baseline gap-2 text-[11px]">
      <span className="w-16 shrink-0 text-muted-foreground">{k}</span>
      <span
        className={cn(
          "min-w-0 break-words text-foreground",
          mono && "font-mono text-[10px]"
        )}
      >
        {v}
      </span>
    </div>
  )
}

export function NodeCodeDialog({
  open,
  onOpenChange,
  node,
  title,
  def,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  node: RunbookNode
  title: string
  def?: NodeDef
}) {
  // callback ref → state: a Radix portal can attach the host div after
  // this component's effects fire, so keying the mount on the element
  // itself (not just `open`) is what guarantees Monaco actually lands
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null)
  const [editorError, setEditorError] = useState("")
  const edRef = useRef<{
    dispose(): void
    layout(): void
    updateOptions(o: Record<string, unknown>): void
  } | null>(null)
  const mode = useResolvedMode()
  const codeFont = useCodeFont()
  const code = typeof node.params.code === "string" ? node.params.code : ""
  const lang = langOf(node.ref)
  const fn =
    typeof node.params.function_name === "string"
      ? node.params.function_name
      : ""
  const envPy =
    node.env && typeof node.env === "object"
      ? (node.env as Record<string, unknown>).python
      : undefined

  // a read-only themed Monaco — lazy-imported so opening a canvas
  // doesn't pay the editor's module cost (or load it into test envs);
  // mounted only while the dialog is open
  useEffect(() => {
    if (!open || !hostEl) return
    let disposed = false
    // a previous failed mount leaves the message rendered INSIDE the
    // host — clear it before retrying or it overlaps the new editor
    setEditorError("")
    void import("@/lib/monaco-setup")
      .then(({ monaco, defineSorceryTheme, sorceryThemeName }) => {
        if (disposed || !hostEl.isConnected) return
        edRef.current = monaco.editor.create(hostEl, {
          value: code,
          language: lang,
          // hard read-only: no edits, no caret writes, a hover message
          // explains why when someone tries to type
          readOnly: true,
          domReadOnly: true,
          readOnlyMessage: {
            value: "read-only — installed source runs as-is",
          },
          automaticLayout: true,
          minimap: { enabled: false },
          ...codeFontSpec(),
          lineNumbers: "on",
          scrollBeyondLastLine: false,
          scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
          wordWrap: "on",
          renderWhitespace: "none",
          padding: { top: 8, bottom: 8 },
          cursorStyle: "line",
          contextmenu: false,
          selectionClipboard: true,
        })
        try {
          defineSorceryTheme(mode === "dark")
          monaco.editor.setTheme(sorceryThemeName(mode === "dark"))
        } catch {
          /* stock theme fallback */
        }
        // the dialog zoom-in animation can leave Monaco measured at the
        // pre-animation size — a post-animation layout forces a repaint;
        // guarded: the dialog may have closed (ed disposed) by then
        requestAnimationFrame(() => {
          if (!disposed) edRef.current?.layout()
        })
      })
      .catch((e) =>
        setEditorError(e instanceof Error ? e.message : String(e))
      )
    return () => {
      disposed = true
      edRef.current?.dispose()
      edRef.current = null
    }
  }, [open, hostEl, code, lang, mode])

  // font follows Appearance settings while the dialog is open
  useEffect(() => {
    const ed = edRef.current
    if (typeof ed?.updateOptions === "function") ed.updateOptions(codeFont)
  }, [codeFont])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* sm:max-w-* must be set — DialogContent's baked-in sm:max-w-sm
       * (384px) is a media-query utility that beats any plain max-w-* */}
      <DialogContent className="max-h-[85vh] w-[85vw] max-w-[calc(100%-2rem)] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="text-sm">
            {title}
            <span className="ml-2 font-mono text-micro font-normal text-muted-foreground">
              {node.ref}
            </span>
          </DialogTitle>
        </DialogHeader>

        <div className="flex gap-4">
          <NodePreview node={node} title={title} def={def} lang={lang} />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-1">
            <MetaRow k="Kind" v={node.kind} />
            <MetaRow k="Language" v={lang !== "plaintext" ? lang : undefined} />
            <MetaRow k="Entry" v={fn ? `${fn}()` : undefined} mono />
            <MetaRow k="Ref" v={node.ref} mono />
            <MetaRow
              k="Python env"
              v={typeof envPy === "string" ? envPy : undefined}
              mono
            />
            <MetaRow k="Description" v={def?.description} />
          </div>
        </div>

        {code ? (
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[11px] text-muted-foreground">Code</span>
              <span className="text-[10px] capitalize text-muted-foreground/70">
                {lang}
              </span>
            </div>
            <div
              ref={setHostEl}
              data-slot="code-editor"
              className="h-[45vh] overflow-hidden rounded-md border border-border"
            >
              {editorError && (
                <div className="flex h-full items-center justify-center p-4 text-center text-[11px] text-destructive">
                  couldn't load the editor: {editorError}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-[11px] text-muted-foreground">
            this node has no code — its behavior comes from its kind and params
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
