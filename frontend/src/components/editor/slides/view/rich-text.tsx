/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* In-place text editing — dblclick a text/shape element → contenteditable
 * over the element's box. Position comes from the element's LIVE DOM
 * rect (data-elid), not layout math — so it tracks scale, scroll and
 * panel resizes exactly. On blur/Escape the HTML becomes
 * paragraphs+runs again; the bar above carries B/I/U via execCommand
 * (our html→runs parser already round-trips those tags). */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Bold, Italic, Type, Underline } from "lucide-react"
import { useSlides } from "../store"
import { slideAt, updateElement } from "../model/ops"
import { OFFICE_FONTS, STUDIO_FONTS } from "./fonts"
import type { TextParagraph, TextRun } from "../model/types"

/** paragraphs → editor DOM. Built with createElement + style props (never
 * innerHTML): run color/fontFamily come from the .pptx XML and a crafted
 * deck could smuggle markup into a quoted style attribute. */
export function paragraphsToEditDom(paras: TextParagraph[]): HTMLElement[] {
  return paras.map((p) => {
    const pd = document.createElement("div")
    for (const r of p.runs) {
      let inner: HTMLElement = pd
      if (r.bold) inner = inner.appendChild(document.createElement("b"))
      if (r.italic) inner = inner.appendChild(document.createElement("i"))
      if (r.underline) inner = inner.appendChild(document.createElement("u"))
      const leaf = document.createTextNode(r.text || "")
      /* carry run-level type as inline styles — dropping them here is
       * why the box visually changes font/size while editing */
      if (r.color || r.fontSize || r.fontFamily) {
        const span = document.createElement("span")
        if (r.color) span.style.color = r.color
        if (r.fontSize) span.style.fontSize = `${r.fontSize}pt`
        if (r.fontFamily) span.style.fontFamily = r.fontFamily
        span.appendChild(leaf)
        inner.appendChild(span)
      } else {
        inner.appendChild(leaf)
      }
    }
    if (!pd.childNodes.length) pd.appendChild(document.createElement("br"))
    return pd
  })
}

/** innerHTML → paragraphs: each block child (div/br boundary) is a
 * paragraph; nested inline tags become run flags. */
export function htmlToParagraphs(root: HTMLElement): TextParagraph[] {
  const paras: TextParagraph[] = []
  const flush = (text: string, flags: Partial<TextRun>) => {
    if (!paras.length) paras.push({ runs: [] })
    const p = paras[paras.length - 1]
    const last = p.runs[p.runs.length - 1]
    if (last && last.bold === flags.bold && last.italic === flags.italic &&
        last.underline === flags.underline && last.color === flags.color &&
        last.fontSize === flags.fontSize && last.fontFamily === flags.fontFamily)
      last.text += text
    else p.runs.push({ text, ...flags })
  }
  const walk = (n: Node, flags: Partial<TextRun>) => {
    if (n.nodeType === Node.TEXT_NODE) {
      flush(n.textContent ?? "", flags)
      return
    }
    if (!(n instanceof HTMLElement)) return
    const tag = n.tagName.toLowerCase()
    const fw = n.style.fontWeight
    const f = {
      /* execCommand emits either <b> or <span style="font-weight:bold">
       * depending on the browser — "bold"/"bolder" are words, not 700,
       * so check both forms or the flag silently drops at commit */
      bold: flags.bold || tag === "b" || tag === "strong" ||
        fw === "bold" || fw === "bolder" ||
        (fw !== "" && Number(fw) >= 600),
      italic: flags.italic || tag === "i" || tag === "em" ||
        n.style.fontStyle === "italic",
      underline: flags.underline || tag === "u" ||
        n.style.textDecoration.includes("underline"),
      color: n.style.color || flags.color,
      /* per-run type must round-trip — the fill below emits
       * font-size in pt; px values (foreign paste) convert at 0.75 */
      fontSize: n.style.fontSize
        ? n.style.fontSize.endsWith("pt")
          ? parseFloat(n.style.fontSize)
          : parseFloat(n.style.fontSize) * 0.75
        : flags.fontSize,
      fontFamily: n.style.fontFamily
        ? n.style.fontFamily.replace(/^["']|["']$/g, "")
        : flags.fontFamily,
    }
    const block = tag === "div" || tag === "p"
    if (block) paras.push({ runs: [] })
    if (tag === "br") { paras.push({ runs: [] }); return }
    for (const c of Array.from(n.childNodes)) walk(c, f)
  }
  for (const c of Array.from(root.childNodes)) walk(c, {})
  return paras.length ? paras.filter((p) => p.runs.length || p === paras[0])
    .map((p) => ({ ...p, runs: p.runs.length ? p.runs : [{ text: "" }] }))
    : [{ runs: [{ text: "" }] }]
}

function FontRow({ family, onPick }: { family: string; onPick: (f: string) => void }) {
  return (
    <button
      className="block w-full rounded px-2 py-1 text-left text-micro text-foreground hover:bg-accent"
      style={{ fontFamily: family }}
      onMouseDown={(e) => { e.preventDefault(); onPick(family) }}
    >
      {family}
    </button>
  )
}

export function RichTextOverlay({ tabId, scale }: { tabId: string; scale: number }) {
  const doc = useSlides((s) => s.docs[tabId])
  const host = useRef<HTMLDivElement>(null)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [fontOpen, setFontOpen] = useState(false)
  const el = doc
    ? slideAt(doc.deck, doc.slideId)?.elements.find((e) => e.id === doc.editingElId)
    : undefined

  /* measure the element's rendered box — the only position that's
   * always right regardless of stage centering math */
  const measure = useCallback(() => {
    if (!el) return
    /* scope to the stage — rail thumbnails render the same data-elid
     * and querySelector would otherwise measure the thumbnail */
    /* scope to THIS editor's stage — a second slide editor in a split
     * pane would otherwise serve its element's rect instead */
    const node = document.querySelector(`[data-stage="${tabId}"] [data-elid="${el.id}"]`)
    if (node) setRect(node.getBoundingClientRect())
  }, [el, tabId])
  useLayoutEffect(measure, [measure])
  useEffect(() => {
    window.addEventListener("scroll", measure, true)
    window.addEventListener("resize", measure)
    return () => {
      window.removeEventListener("scroll", measure, true)
      window.removeEventListener("resize", measure)
    }
  }, [measure])

  /* fill + focus must run AFTER the div mounts — rect starts null so
   * the first commit renders no div; a [el?.id]-only passive effect
   * would fire against a null host and never rerun, leaving an empty,
   * unfocused box that looks like a placeholder and can't be typed in */
  const filledFor = useRef("")
  useLayoutEffect(() => {
    const div = host.current
    if (!div || !el || (el.type !== "text" && el.type !== "shape")) return
    // fill once per editing session — rect changes on scroll/resize and
    // must not reset the user's in-progress text
    if (filledFor.current === el.id) return
    filledFor.current = el.id
    const paras = el.paragraphs ?? [{ runs: [{ text: "" }] }]
    div.replaceChildren(...paragraphsToEditDom(paras))
    div.focus()
    const sel = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(div); range.collapse(false)
    sel?.removeAllRanges(); sel?.addRange(range)
  }, [el, rect])

  /* capture the edit target at mount — clicking the rail mid-edit
   * changes doc.slideId, and a commit aimed at the NEW slide silently
   * discards the text (element lives on the old one) */
  const targetRef = useRef<{ slideId: string; elId: string } | null>(null)
  const committedRef = useRef(false)
  useLayoutEffect(() => {
    if (el && !targetRef.current)
      targetRef.current = { slideId: doc.slideId, elId: el.id }
  }, [el, doc])

  const commit = useCallback(() => {
    if (committedRef.current) return
    committedRef.current = true
    const div = host.current
    const t = targetRef.current
    const st = useSlides.getState()
    st.setEditing(tabId, undefined)
    if (!div || !t) return
    const paragraphs = htmlToParagraphs(div)
    st.mutate(tabId, (d) => updateElement(d, t.slideId, t.elId, { paragraphs }))
  }, [tabId])
  /* deliberately NO commit-on-unmount: React StrictMode replays a fake
   * unmount on first mount, which would fire commit → setEditing
   * instantly and make text impossible to edit. The slide-switch case
   * is covered by blurring the editor before select() (rail/index). */

  if (!doc || !el || (el.type !== "text" && el.type !== "shape") || !rect)
    return null

  const fmt = (cmd: "bold" | "italic" | "underline") => {
    /* styleWithCSS=true → execCommand emits <span style="…"> for every
     * command — fontName lands as font-family, which htmlToParagraphs
     * already round-trips (and the bold/italic/underline span forms are
     * handled there too) */
    document.execCommand("styleWithCSS", false, "true")
    document.execCommand(cmd)
    host.current?.focus()
  }
  const setFont = (family: string) => {
    document.execCommand("styleWithCSS", false, "true")
    document.execCommand("fontName", false, family)
    host.current?.focus()
    setFontOpen(false)
  }
  const FBtn = ({ cmd, children }: { cmd: "bold" | "italic" | "underline"; children: React.ReactNode }) => (
    <button
      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
      onMouseDown={(e) => { e.preventDefault(); fmt(cmd) }}
    >
      {children}
    </button>
  )

  return (
    <>
      {/* mini format bar just above the edit box */}
      <div
        className="fixed z-50 flex items-center gap-0.5 rounded-md border border-border/60 bg-popover px-1 py-0.5 shadow-md"
        style={{ left: rect.left, top: rect.top - 32 }}
      >
        <FBtn cmd="bold"><Bold className="h-3.5 w-3.5" /></FBtn>
        <FBtn cmd="italic"><Italic className="h-3.5 w-3.5" /></FBtn>
        <FBtn cmd="underline"><Underline className="h-3.5 w-3.5" /></FBtn>
        <span className="relative">
          <button
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="font family"
            onMouseDown={(e) => { e.preventDefault(); setFontOpen((v) => !v) }}
          >
            <Type className="h-3.5 w-3.5" />
          </button>
          {fontOpen && (
            <span className="absolute left-0 top-full z-50 mt-0.5 w-40 rounded-md border border-border/60 bg-popover p-1 shadow-lg">
              <p className="px-2 pb-0.5 pt-1 text-[9px] font-medium uppercase tracking-wider text-muted-foreground/60">
                Studio
              </p>
              {STUDIO_FONTS.map((f) => (
                <FontRow key={f} family={f} onPick={setFont} />
              ))}
              <p className="mt-0.5 border-t border-border/50 px-2 pb-0.5 pt-1.5 text-[9px] font-medium uppercase tracking-wider text-muted-foreground/60">
                Office
              </p>
              {OFFICE_FONTS.map((f) => (
                <FontRow key={f} family={f} onPick={setFont} />
              ))}
            </span>
          )}
        </span>
      </div>
      <div
        ref={host}
        contentEditable
        suppressContentEditableWarning
        className="fixed z-40 overflow-hidden bg-white/95 outline outline-2 outline-primary"
        style={{
          left: rect.left, top: rect.top,
          width: rect.width, height: rect.height,
          transform: `rotate(${el.rotate}deg)`,
          padding: (el.padding ?? 4) * scale,
          fontSize: (el.fontSize ?? 18) * 1.333 * scale,
          color: el.color ?? "#1f1f1f", textAlign: el.align ?? "left",
          caretColor: "#1f1f1f",
          fontFamily: el.fontFamily,
          display: "flex", flexDirection: "column",
          justifyContent: el.valign === "middle" ? "center"
            : el.valign === "bottom" ? "flex-end" : "flex-start",
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          /* Cmd/Ctrl+S must reach the app's save handler — swallowing
           * it here leaves the browser's own Save Page dialog (the
           * "file explorer") as the fallback. Editing keys and Cmd+Z
           * (native text undo, NOT deck undo) stay contained. */
          const isSave = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s"
          if (!isSave) e.stopPropagation()
          if (e.key === "Escape") commit()
        }}
      />
    </>
  )
}
