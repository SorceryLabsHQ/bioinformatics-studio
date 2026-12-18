/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Quick-add bubble — drag an edge off a port and release on empty
 * canvas → a searchable menu opens at the drop point; picking a node
 * spawns it there, pre-wired to the dragged handle (the best dtype-
 * compatible socket). Mirrors sorcery-studio's QuickAddMenu —
 * the "connected insert" gesture that keeps flow-building in one
 * motion instead of: open palette → drag → reconnect.
 *
 * Items are NodeDefs (system + installed custom), so whatever the
 * Nodes panel can drag, this can offer — no second registry. */

import { useEffect, useMemo, useRef, useState } from "react"
import {
  Boxes, Database, File, FileInput, FileOutput, Folder,
  Loader2, Puzzle, Search, SquareFunction,
} from "lucide-react"
import { filterItems, type QuickAddItem } from "./model/quick-add"

export type { QuickAddItem } from "./model/quick-add"

const GROUP_ICON: Record<string, typeof Boxes> = {
  Data: Database,
  Files: FileInput,
  Scripts: SquareFunction,
  "I/O": FileOutput,
  Custom: Puzzle,
}

interface Props {
  x: number
  y: number
  items: QuickAddItem[]
  loading?: boolean
  /** `@`-mode results — null = not in file mode / no search yet */
  files?: QuickAddItem[] | null
  filesLoading?: boolean
  /** the menu reports its raw query upward so the hook can run the
   * workspace file search when it starts with `@` */
  onQueryChange?: (q: string) => void
  /** which side the connection started from — the hint line tells the
   * user which direction the auto-wire will go; undefined = a bare
   * Shift+A spawn, nothing to wire */
  dir?: "in" | "out"
  onSelect: (item: QuickAddItem) => void
  onClose: () => void
}

const MENU_W = 288
const MENU_H = 340

export function QuickAddMenu({
  x, y, items, loading, files, filesLoading, onQueryChange,
  dir, onSelect, onClose,
}: Props) {
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  /* `@`-mode: the hook's debounced workspace search supplies `files`;
   * node filtering never sees the `@` query */
  const fileMode = query.startsWith("@")
  /* rows render once their source resolved — and in file mode STAY
   * rendered while the next search is in flight: blanking the list to a
   * spinner on every keystroke made typing feel glitchy. Stale rows are
   * dimmed instead, VS Code-style. */
  const ready = fileMode ? files !== null : !loading
  const filtered = useMemo(
    () => (fileMode ? (files ?? []) : filterItems(items, query)),
    [fileMode, files, items, query]
  )

  useEffect(() => onQueryChange?.(query), [query, onQueryChange])

  useEffect(() => setActive(0), [query])
  useEffect(() => {
    inputRef.current?.focus()
  }, [])
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-qa="${active}"]`)
      ?.scrollIntoView({ block: "nearest" })
  }, [active])

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActive((i) => Math.min(i + 1, filtered.length - 1))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActive((i) => Math.max(i - 1, 0))
    } else if (e.key === "Enter") {
      e.preventDefault()
      const item = filtered[active]
      if (item) onSelect(item)
    } else if (e.key === "Escape") {
      e.preventDefault()
      onClose()
    }
  }

  const left = Math.max(8, Math.min(x, window.innerWidth - MENU_W - 8))
  const top = Math.max(8, Math.min(y, window.innerHeight - MENU_H - 8))

  return (
    <>
      <div className="fixed inset-0 z-40" onMouseDown={onClose} />
      <div
        className="fixed z-50 w-72 overflow-hidden rounded-lg border border-border bg-popover shadow-xl"
        style={{ left, top }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder="Search nodes — @ to add a file"
            className="w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground/60"
          />
          <kbd className="rounded border border-border bg-muted px-1 text-[10px] text-muted-foreground">
            esc
          </kbd>
        </div>

        <div
          ref={listRef}
          className={`max-h-[288px] overflow-y-auto py-1 ${
            fileMode && filesLoading ? "opacity-60" : ""
          }`}
        >
          {fileMode && filesLoading && files === null && (
            <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Searching files…
            </div>
          )}
          {fileMode && files === null && (
            <div className="px-3 py-3 text-xs text-muted-foreground">
              Keep typing to search workspace files
            </div>
          )}
          {!fileMode && loading && (
            <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading nodes…
            </div>
          )}
          {ready && filtered.length === 0 && (
              <div className="px-3 py-3 text-xs text-muted-foreground">
                {fileMode
                  ? `No files match “${query.slice(1).trim()}”`
                  : `No nodes match “${query}”`}
              </div>
            )}
          {ready && filtered.map((item, i) => {
            const Icon = item.fileType
              ? item.fileType === "directory" ? Folder : File
              : GROUP_ICON[item.def.category] ?? Boxes
            /* a dragged-socket spawn dims defs with no compatible
             * socket — still selectable, just clearly off-target */
            const dim =
              item.wirable === false ? "opacity-50" : ""
            /* file rows: basename + muted parent dir (quick-open style) */
            const fpath = item.fileType
              ? String(item.params?.path ?? item.params?.value ?? "")
              : ""
            const slash = fpath.lastIndexOf("/")
            return (
              <button
                key={item.key}
                data-qa={i}
                onMouseEnter={() => setActive(i)}
                onClick={() => onSelect(item)}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs ${dim} ${
                  i === active ? "bg-accent" : ""
                }`}
              >
                <span className="min-w-0 flex-1 truncate" title={fpath || item.def.title}>
                  {item.fileType ? (
                    <>
                      {fpath.slice(slash + 1)}
                      {slash > 0 && (
                        <span className="text-muted-foreground/60">
                          {"  "}{fpath.slice(0, slash)}
                        </span>
                      )}
                    </>
                  ) : (
                    item.def.title
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-1 text-[10px] uppercase tracking-wide text-muted-foreground">
                  <Icon className="h-3 w-3" />
                  {item.fileType ?? item.def.category}
                </span>
              </button>
            )
          })}
        </div>

        <div className="border-t border-border/60 px-3 py-1.5 text-[10px] text-muted-foreground">
          {fileMode
            ? "Enter to drop the file as a node"
            : dir
              ? `Enter to add & wire ${dir === "out" ? "into its input" : "from its output"}`
              : "Enter to add node"}
        </div>
      </div>
    </>
  )
}
