/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Docx editor — .docx opens like a file. Ingest: buffer bytes →
 * mammoth → HTML → Tiptap. Edits → noteEdit (HTML in backups, same
 * contract as slides). Save: editor-bridge serializes HTML →
 * html-to-docx → .pptx-style binary write. */

import { useEffect, useState } from "react"
import { EditorContent, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { TextStyle, FontFamily, FontSize } from "@tiptap/extension-text-style"
import { Color } from "@tiptap/extension-color"
import { Link } from "@tiptap/extension-link"
import { TextAlign } from "@tiptap/extension-text-align"
import { Highlight } from "@tiptap/extension-highlight"
import { Underline } from "@tiptap/extension-underline"
import { Image } from "@tiptap/extension-image"
import { Table, TableRow, TableCell, TableHeader } from "@tiptap/extension-table"
import { TaskList } from "@tiptap/extension-task-list"
import { TaskItem } from "@tiptap/extension-task-item"
import * as mammoth from "mammoth"
import { Node } from "@tiptap/core"
import { api } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"
import type { PaneTab } from "@/stores/panes"
import { useDocs } from "./store"
import { DocsToolbar } from "./toolbar"
import { DocxPagination, PAGE } from "./pagination"
import "./docs.css"

/* paints N white 8.5×11 sheets behind the prose — the pagination
 * plugin's spacers land block starts on page tops; these are purely
 * visual. */
function DocsPages({ editor }: { editor: ReturnType<typeof useEditor> }) {
  const [pages, setPages] = useState(1)
  useEffect(() => {
    if (!editor) return
    const ro = new ResizeObserver(() => {
      const h = editor.view.dom.scrollHeight
      setPages(Math.max(1, Math.ceil(h / PAGE)))
    })
    ro.observe(editor.view.dom)
    return () => ro.disconnect()
  }, [editor])

  return (
    <div className="relative mx-auto w-[8.5in] py-6">
      <div className="absolute inset-0 flex flex-col gap-8 py-6" aria-hidden>
        {Array.from({ length: pages }, (_, i) => (
          <div key={i} className="docs-page h-[11in]" />
        ))}
      </div>
      <div
        className="relative"
        /* same bubbling claim as the nbk — PM inserted the image but
         * the pane would still open the file as a tab */
        onDrop={(e) => {
          const d = e.dataTransfer
          if (!d) return
          if ([...d.files].some((f) => f.type.startsWith("image/"))) {
            e.stopPropagation()
            return
          }
          try {
            const ws = d.getData("application/x-sorcery-file")
            if (ws && /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(
              (JSON.parse(ws) as { path?: string }).path ?? ""
            )) e.stopPropagation()
          } catch { /* not ours — let the pane open it */ }
        }}
      >
        <EditorContent editor={editor} />
      </div>
    </div>
  )
}

/* Explicit page-break node — Ctrl+Enter or the toolbar. Renders as a
 * full-bleed line across the page card; exports to a real Word page
 * break via html-to-docx. */
const PageBreakNode = Node.create({
  name: "pageBreak",
  group: "block",
  atom: true,
  parseHTML: () => [{ tag: 'hr[data-pagebreak]' }],
  renderHTML: () => ["hr", { "data-pagebreak": "", class: "docs-page-break" }],
  addCommands() {
    return {
      insertPageBreak: () => ({ commands }) =>
        commands.insertContent({ type: "pageBreak" }),
    }
  },
  addKeyboardShortcuts() {
    return { "Mod-Enter": () => this.editor.commands.insertPageBreak() }
  },
})
declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    pageBreak: { insertPageBreak: () => ReturnType }
  }
}

function b64ToBuf(b64: string): ArrayBuffer {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

export function DocxEditor({ tab }: { tab: PaneTab }) {
  const tabId = tab.id
  const buffers = useWorkbench((s) => s.buffers)
  const backup = useWorkbench((s) => s.backups[tabId])
  const doc = useDocs((s) => s.docs[tabId])
  const [loadErr, setLoadErr] = useState<string | null>(null)

  const editor = useEditor({
    extensions: [
      StarterKit,
      TextStyle, FontFamily, FontSize, Color,
      Highlight.configure({ multicolor: true }),
      Underline, Image,
      Link.configure({ openOnClick: false }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      Table.configure({ resizable: true }), TableRow, TableHeader, TableCell,
      TaskList, TaskItem.configure({ nested: true }),
      PageBreakNode,
      DocxPagination,
    ],
    autofocus: false,
    editorProps: {
      attributes: {
        class: "docs-prose outline-none",
      },
      /* drop images (OS files or workspace explorer drags) — insert an
       * image node at the drop point */
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false
        const d = event.dataTransfer
        if (!d) return false
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
          ?? view.state.selection.from
        const wsFile = d.getData("application/x-sorcery-file")
        if (wsFile) {
          try {
            const { ws, path } = JSON.parse(wsFile)
            if (!/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(path)) return false
            event.preventDefault()
            const src = api.downloadUrl(ws, path)
            view.dispatch(view.state.tr.insert(pos,
              view.state.schema.nodes.image.create({ src })))
            return true
          } catch { return false }
        }
        const file = [...d.files].find((f) => f.type.startsWith("image/"))
        if (!file) return false
        event.preventDefault()
        const r = new FileReader()
        r.onload = () => view.dispatch(view.state.tr.insert(pos,
          view.state.schema.nodes.image.create({ src: String(r.result) })))
        r.readAsDataURL(file)
        return true
      },
      handlePaste: (view, event) => {
        const file = [...(event.clipboardData?.files ?? [])]
          .find((f) => f.type.startsWith("image/"))
        if (!file) return false
        const r = new FileReader()
        r.onload = () => view.dispatch(view.state.tr.insert(
          view.state.selection.from,
          view.state.schema.nodes.image.create({ src: String(r.result) })))
        r.readAsDataURL(file)
        return true
      },
    },
    onUpdate: ({ editor: e }) => useDocs.getState().setHtml(tabId, e.getHTML()),
  })

  /* ingest: editor-backup HTML wins (hot-exit/cross-window), else
   * decode the .docx bytes → mammoth → HTML */
  useEffect(() => {
    const live = backup
    if (live !== undefined) {
      useDocs.getState().ingest(tabId, live)
      return
    }
    /* doc already ingested → don't re-parse the buffer. After a save
     * the buffer carries our own fresh docx bytes; re-running mammoth
     * would replace editor state with normalized HTML = "reset". */
    if (useDocs.getState().docs[tabId]) return
    const buf = buffers[tabId]
    if (!buf) return
    if (tab.path?.endsWith(".doc")) {
      setLoadErr(".doc is the legacy OLE format — convert to .docx to edit")
      return
    }
    if (!buf.content) {
      useDocs.getState().ingest(tabId, "<p></p>")
      return
    }
    let off = false
    ;(async () => {
      try {
        const { value } = await mammoth.convertToHtml({ arrayBuffer: b64ToBuf(buf.content) })
        if (!off) useDocs.getState().ingest(tabId, value || "<p></p>")
      } catch {
        if (!off) setLoadErr("couldn't parse document")
      }
    })()
    return () => { off = true }
  }, [tabId, backup, buffers, tab.path, doc])

  /* doc html → editor (once per ingest; no echo while the user types
   * because setHtml doesn't rewrite editor content) */
  useEffect(() => {
    if (editor && doc && editor.getHTML() !== doc.html && doc.html !== "")
      editor.commands.setContent(doc.html)
  }, [editor, doc])

  useEffect(() => () => {
    useDocs.getState().drop(tabId)
  }, [tabId])

  if (loadErr)
    return (
      <div className="flex h-full items-center justify-center bg-muted/20">
        <p className="text-micro text-muted-foreground">{loadErr}</p>
      </div>
    )
  if (!doc)
    return (
      <div className="flex h-full items-center justify-center bg-muted/20">
        <p className="animate-pulse text-micro text-muted-foreground">
          Converting document…
        </p>
      </div>
    )

  return (
    <div className="flex h-full flex-col">
      <DocsToolbar editor={editor} />
      <div className="min-h-0 flex-1 overflow-y-auto bg-muted/40 py-1">
        <DocsPages editor={editor} />
      </div>
    </div>
  )
}
