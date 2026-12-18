/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Docs toolbar — Google Docs-style controls over the Tiptap editor:
 * headings, font family/size, B/I/U/S, color+highlight, align, lists,
 * link, insert (table/hr/image), undo/redo. */

import { useState, type ReactNode } from "react"
import type { Editor } from "@tiptap/react"
import {
  AlignCenter, AlignJustify, AlignLeft, AlignRight, Bold, Highlighter,
  Image as ImageIcon, Italic, Link2, List, ListOrdered, ListTodo,
  Minus, Palette, Quote, Redo2, RemoveFormatting, Table2, Type, Undo2,
} from "lucide-react"
import { cn } from "@/lib/utils"

function Btn({ title, onClick, children, active, disabled }: {
  title: string; onClick: () => void; children: ReactNode
  active?: boolean; disabled?: boolean
}) {
  return (
    <button
      title={title} disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        "rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground",
        active && "bg-accent text-foreground",
        disabled && "opacity-40"
      )}
    >
      {children}
    </button>
  )
}

const Sep = () => <span className="mx-0.5 h-5 w-px bg-border/50" />
const FONTS = ["Arial", "Georgia", "Verdana", "Trebuchet MS", "Courier New", "Times New Roman"]
const SIZES = [9, 10, 11, 12, 14, 18, 24, 30, 36, 48]

export function DocsToolbar({ editor }: { editor: Editor | null }) {
  const [fontOpen, setFontOpen] = useState(false)
  const [sizeOpen, setSizeOpen] = useState(false)
  if (!editor) return null
  const c = () => editor.chain().focus()

  const selCls =
    "absolute left-0 top-full z-40 mt-1 w-40 rounded-md border border-border/60 bg-popover p-1 shadow-lg"

  return (
    <div className="flex items-center gap-0.5 border-b border-border/40 px-2 py-1">
      <Btn title="undo" disabled={!editor.can().undo()} onClick={() => c().undo().run()}>
        <Undo2 className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="redo" disabled={!editor.can().redo()} onClick={() => c().redo().run()}>
        <Redo2 className="h-3.5 w-3.5" />
      </Btn>
      <Sep />
      {/* paragraph style */}
      <select
        className="h-7 rounded border border-border/50 bg-transparent px-1 text-micro outline-none"
        value={
          editor.isActive("heading", { level: 1 }) ? "h1"
          : editor.isActive("heading", { level: 2 }) ? "h2"
          : editor.isActive("heading", { level: 3 }) ? "h3" : "p"
        }
        onChange={(e) => {
          const v = e.target.value
          if (v === "p") c().setParagraph().run()
          else c().setHeading({ level: Number(v[1]) as 1 | 2 | 3 }).run()
        }}
      >
        <option value="p">Normal</option>
        <option value="h1">Heading 1</option>
        <option value="h2">Heading 2</option>
        <option value="h3">Heading 3</option>
      </select>
      <Sep />
      {/* font family */}
      <span className="relative">
        <Btn title="font" onClick={() => { setFontOpen((v) => !v); setSizeOpen(false) }}>
          <Type className="h-3.5 w-3.5" />
        </Btn>
        {fontOpen && (
          <>
            <span className="fixed inset-0 z-30" onClick={() => setFontOpen(false)} />
            <div className={selCls}>
              {FONTS.map((f) => (
                <button
                  key={f} style={{ fontFamily: f }}
                  className="block w-full rounded px-2 py-1 text-left text-micro hover:bg-accent"
                  onClick={() => { c().setFontFamily(f).run(); setFontOpen(false) }}
                >
                  {f}
                </button>
              ))}
            </div>
          </>
        )}
      </span>
      {/* font size */}
      <span className="relative">
        <Btn title="size" onClick={() => { setSizeOpen((v) => !v); setFontOpen(false) }}>
          <span className="w-5 text-micro font-medium">Aa</span>
        </Btn>
        {sizeOpen && (
          <>
            <span className="fixed inset-0 z-30" onClick={() => setSizeOpen(false)} />
            <div className={selCls}>
              {SIZES.map((s) => (
                <button
                  key={s}
                  className="block w-full rounded px-2 py-1 text-left text-micro hover:bg-accent"
                  onClick={() => { c().setFontSize(`${s}pt`).run(); setSizeOpen(false) }}
                >
                  {s}pt
                </button>
              ))}
            </div>
          </>
        )}
      </span>
      <Sep />
      <Btn title="bold" active={editor.isActive("bold")} onClick={() => c().toggleBold().run()}>
        <Bold className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="italic" active={editor.isActive("italic")} onClick={() => c().toggleItalic().run()}>
        <Italic className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="underline" active={editor.isActive("underline")} onClick={() => c().toggleUnderline().run()}>
        <span className="font-medium underline">U</span>
      </Btn>
      <Btn title="strikethrough" active={editor.isActive("strike")} onClick={() => c().toggleStrike().run()}>
        <span className="font-medium line-through">S</span>
      </Btn>
      <label title="text color" className="relative flex items-center rounded p-1.5 text-muted-foreground hover:bg-accent">
        <Palette className="h-3.5 w-3.5" />
        <input
          type="color" className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          onChange={(e) => c().setColor(e.target.value).run()}
        />
      </label>
      <label title="highlight" className="relative flex items-center rounded p-1.5 text-muted-foreground hover:bg-accent">
        <Highlighter className="h-3.5 w-3.5" />
        <input
          type="color" className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          onChange={(e) => c().setHighlight({ color: e.target.value }).run()}
        />
      </label>
      <Sep />
      <Btn title="align left" active={editor.isActive({ textAlign: "left" })} onClick={() => c().setTextAlign("left").run()}>
        <AlignLeft className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="align center" active={editor.isActive({ textAlign: "center" })} onClick={() => c().setTextAlign("center").run()}>
        <AlignCenter className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="align right" active={editor.isActive({ textAlign: "right" })} onClick={() => c().setTextAlign("right").run()}>
        <AlignRight className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="justify" active={editor.isActive({ textAlign: "justify" })} onClick={() => c().setTextAlign("justify").run()}>
        <AlignJustify className="h-3.5 w-3.5" />
      </Btn>
      <Sep />
      <Btn title="bullet list" active={editor.isActive("bulletList")} onClick={() => c().toggleBulletList().run()}>
        <List className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="numbered list" active={editor.isActive("orderedList")} onClick={() => c().toggleOrderedList().run()}>
        <ListOrdered className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="task list" active={editor.isActive("taskList")} onClick={() => c().toggleTaskList().run()}>
        <ListTodo className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="blockquote" active={editor.isActive("blockquote")} onClick={() => c().toggleBlockquote().run()}>
        <Quote className="h-3.5 w-3.5" />
      </Btn>
      <Sep />
      <Btn
        title="link"
        active={editor.isActive("link")}
        onClick={() => {
          const url = window.prompt("Link URL — empty removes")
          if (url === null) return
          if (url === "") c().unsetLink().run()
          else c().setLink({ href: url }).run()
        }}
      >
        <Link2 className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="insert table" onClick={() => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>
        <Table2 className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="horizontal rule" onClick={() => c().setHorizontalRule().run()}>
        <Minus className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="page break (⌘Enter)" onClick={() => c().insertPageBreak().run()}>
        <span className="font-mono text-[10px] font-bold leading-none">⏎</span>
      </Btn>
      <Btn title="insert image" onClick={() => {
        const url = window.prompt("Image URL")
        if (url) c().setImage({ src: url }).run()
      }}>
        <ImageIcon className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="clear formatting" onClick={() => c().unsetAllMarks().clearNodes().run()}>
        <RemoveFormatting className="h-3.5 w-3.5" />
      </Btn>
    </div>
  )
}
