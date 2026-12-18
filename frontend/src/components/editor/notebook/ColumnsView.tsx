/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Columns block — Notion-style side-by-side layout inside the .nbk doc.

Doc shape: nbkColumns(group:block) > nbkColumn+ > block+. Created by
dropping a block on the left/right band of another top-level block
(nbkColumnDrop plugin in extensions.ts). Column widths live on each
nbkColumn's `width` attr (percent) — a child attr, not a parent one,
because ProseMirror only re-renders a NodeView when ITS node changes;
sizing on the parent would leave resized columns visually stale. The
resize strip between columns previews locally and commits both columns'
widths in one transaction on pointerup = one undo step. */

import { useRef, useState } from "react"
import { NodeViewContent, NodeViewWrapper } from "@tiptap/react"
import { Ungroup } from "lucide-react"

const MIN_PCT = 10

export function ColumnsView({ editor, getPos }: any) {
  /* no data-drag-handle and no draggable spec — a draggable wrapper
   * would hijack drags on the resize strip and inside column text */
  const ungroup = () => {
    const pos = getPos()
    const cols = editor.state.doc.nodeAt(pos)
    if (!cols) return
    const flat: any[] = []
    cols.forEach((col: any) => col.forEach((b: any) => flat.push(b)))
    editor
      .chain()
      .command(({ tr }: any) => {
        tr.replaceWith(pos, pos + cols.nodeSize, flat)
        return true
      })
      .run()
  }
  return (
    <NodeViewWrapper className="nbk-columns group relative my-3">
      <button
        type="button"
        contentEditable={false}
        onMouseDown={(e) => e.preventDefault()}
        onClick={ungroup}
        title="Ungroup columns — stack the blocks vertically again"
        className="absolute -top-2 right-0 z-10 rounded border border-border bg-popover p-0.5 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-foreground focus:opacity-100 group-hover:opacity-100"
      >
        <Ungroup className="h-3 w-3" />
      </button>
      <NodeViewContent className="nbk-columns-row flex w-full items-stretch" />
    </NodeViewWrapper>
  )
}

export function ColumnView({ node, editor, getPos }: any) {
  const [preview, setPreview] = useState<{ i: number; w: number } | null>(
    null
  )
  const drag = useRef<{
    startX: number
    w0: number
    w1: number
    containerW: number
    colPos: number
    nextPos: number
  } | null>(null)

  // index + sibling count from position (column children of nbkColumns)
  let index = 0
  let count = 1
  try {
    const $pos = editor.state.doc.resolve(getPos())
    if ($pos.parent.type.name === "nbkColumns") {
      index = $pos.index()
      count = $pos.parent.childCount
    }
  } catch {
    /* node mid-removal */
  }

  const w = preview?.i === index ? preview.w : (node.attrs.width ?? 100 / count)
  const isLast = index >= count - 1

  const startResize = (e: React.PointerEvent) => {
    const host = (e.currentTarget as HTMLElement).closest(
      ".nbk-columns-row"
    ) as HTMLElement | null
    if (!host) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    // positions of this column and the next — both get new widths on commit
    let colPos = -1
    let nextPos = -1
    let nextW0 = 0
    try {
      const $pos = editor.state.doc.resolve(getPos())
      const cols = $pos.parent
      colPos = getPos()
      let off = $pos.start()
      for (let i = 0; i < cols.childCount; i++) {
        const c = cols.child(i)
        if (i === index + 1) {
          nextPos = off
          nextW0 = c.attrs.width ?? 100 / cols.childCount
          break
        }
        off += c.nodeSize
      }
    } catch {
      return
    }
    if (nextPos < 0) return
    drag.current = {
      startX: e.clientX,
      w0: node.attrs.width ?? 100 / count,
      w1: nextW0,
      containerW: host.getBoundingClientRect().width,
      colPos,
      nextPos,
    }
  }
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    const delta = ((e.clientX - d.startX) / d.containerW) * 100
    const grown = Math.min(
      Math.max(d.w0 + delta, MIN_PCT),
      d.w0 + d.w1 - MIN_PCT
    )
    setPreview({ i: index, w: grown })
    // preview the next column too — its wrapper is the sibling DOM node
    const el = hostEl(e.currentTarget)
    const sib = el?.nextElementSibling as HTMLElement | null
    if (sib) sib.style.flexBasis = `${d.w0 + d.w1 - grown}%`
  }
  const hostEl = (t: EventTarget) =>
    (t as HTMLElement).closest(".nbk-column") as HTMLElement | null
  const onEnd = (e: React.PointerEvent) => {
    const d = drag.current
    const final = preview?.i === index ? preview.w : null
    drag.current = null
    setPreview(null)
    // clear the sibling preview override
    const sib = hostEl(e.currentTarget)?.nextElementSibling as HTMLElement | null
    if (sib) sib.style.flexBasis = ""
    if (!d || final === null) return
    editor
      .chain()
      .command(({ tr }: any) => {
        tr.setNodeMarkup(d.colPos, undefined, {
          ...node.attrs,
          width: final,
        })
        const next = tr.doc.nodeAt(d.nextPos)
        if (next) {
          tr.setNodeMarkup(d.nextPos, undefined, {
            ...next.attrs,
            width: Math.round((d.w0 + d.w1 - final) * 10) / 10,
          })
        }
        return true
      })
      .run()
  }

  return (
    <NodeViewWrapper
      className="nbk-column relative min-w-0"
      style={{ flexBasis: `${w}%`, flexGrow: 0, flexShrink: 0 }}
    >
      <NodeViewContent className="nbk-column-body h-full pr-1.5" />
      {!isLast && (
        <div
          className="nbk-col-resize absolute -right-1.5 top-0 bottom-0 z-10 w-3 cursor-col-resize"
          title="Drag to resize columns"
          contentEditable={false}
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={startResize}
          onPointerMove={onMove}
          onPointerUp={onEnd}
          onPointerCancel={onEnd}
        >
          <div className="mx-auto h-full w-px bg-transparent transition-colors hover:bg-primary/50" />
        </div>
      )}
    </NodeViewWrapper>
  )
}
