/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* useQuickAdd — the React half of the quick-add gesture. Owns the
 * bubble's open state, the lazy custom-node fetch, and the select→apply
 * commit; the canvas only wires `onConnectEnd` into <ReactFlow> and
 * renders <QuickAddMenu> while `open` is set.
 *
 * All decision logic lives in model/quick-add.ts — this file is just
 * xyflow/React adaptation. */

import { useCallback, useEffect, useRef, useState } from "react"
import { useReactFlow, type FinalConnectionState } from "@xyflow/react"
import { toast } from "sonner"
import { api, type CustomNodeEntry } from "@/lib/api"
import { track } from "@/lib/posthog"
import { useUi } from "@/stores/ui"
import { customGroups, setCustomNodes } from "./model/custom"
import type { GraphOp } from "./model/ops"
import {
  dropFromHandle,
  fileItem,
  quickAddItems,
  quickAddOps,
  rankItems,
  type QuickAddFrom,
  type QuickAddItem,
} from "./model/quick-add"
import type { NodeDef } from "./model/registry"
import { rid, type Runbook } from "./model/types"

/** one /search hit — the shape api.searchFiles returns */
export interface FileHit {
  path: string
  name: string
  type: string
}

/** where the bubble opened and which socket the drag started on —
 * `from` null = a bare Shift+A spawn, no socket to wire */
export interface QuickAddOpen {
  x: number
  y: number
  flowPos: { x: number; y: number }
  from: QuickAddFrom | null
}

export function useQuickAdd(
  model: Runbook | undefined,
  apply: (ops: GraphOp[]) => void,
  /* custom defs come from the same endpoint the Nodes panel uses;
   * injectable so tests don't hit a real backend */
  fetchCustom: () => Promise<{ nodes: CustomNodeEntry[] }> = api.customNodes,
  /* `@query` file search — bound to the runbook's workspace by the
   * canvas; undefined = file mode unavailable (hint row still shows) */
  searchFiles?: (q: string) => Promise<FileHit[]>
) {
  const rf = useReactFlow()
  const [open, setOpen] = useState<QuickAddOpen | null>(null)
  /* null = never fetched (the menu shows its loading row); after the
   * first fetch — success OR failure — the list is whatever's
   * installed, possibly []. The Nodes panel shares the CUSTOM registry,
   * so a warm panel already makes the first open instant. */
  const [custom, setCustom] = useState<NodeDef[] | null>(null)
  /* the nodesVersion at last fetch — a pack install/uninstall bumps
   * it, so the next open after one refetches instead of serving the
   * list from before the palette changed */
  const fetched = useRef(-1)

  const ensureCustom = useCallback(() => {
    const v = useUi.getState().nodesVersion
    if (fetched.current === v) return
    fetched.current = v
    // warm start — defs the panel already installed are offered at once
    // while the fetch refreshes them underneath
    const warm = customGroups().flatMap((g) => g.defs)
    if (warm.length) setCustom(warm)
    void fetchCustom()
      .then(({ nodes }) => {
        setCustomNodes(nodes)
        setCustom(customGroups().flatMap((g) => g.defs))
      })
      .catch(() => setCustom(warm))
  }, [fetchCustom])

  /* xyflow fires onConnectEnd for EVERY released connection — drops on
   * a handle (valid or refused), drops on the pane, re-drags. Only a
   * drag that started on a socket and ended on open canvas is a request
   * for a new node (see dropFromHandle for the full rule). */
  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (!model) return
      const from = dropFromHandle(state)
      if (!from) return
      const { clientX, clientY } =
        "touches" in event
          ? event.changedTouches[0] ?? event.touches[0]
          : event
      setOpen({
        x: clientX,
        y: clientY,
        flowPos: rf.screenToFlowPosition({ x: clientX, y: clientY }),
        from,
      })
      ensureCustom()
    },
    [model, rf, ensureCustom]
  )

  /* Shift+A — the same bubble without a dragged edge. Opens at a
   * client point (the cursor, or the pane center); the pick lands as a
   * plain add_node — no socket exists to wire. */
  const openAt = useCallback(
    (clientX: number, clientY: number) => {
      if (!model) return
      setOpen({
        x: clientX,
        y: clientY,
        flowPos: rf.screenToFlowPosition({ x: clientX, y: clientY }),
        from: null,
      })
      ensureCustom()
    },
    [model, rf, ensureCustom]
  )

  /* ── `@` file search ─────────────────────────────────────────────
   * The menu owns the raw query; when it starts with `@` it reports it
   * here, we debounce + hit /search, and the menu renders these rows
   * instead of node defs. Latest-wins: a stale response never
   * overwrites a newer query's results. */
  const [files, setFiles] = useState<QuickAddItem[] | null>(null)
  const [filesLoading, setFilesLoading] = useState(false)
  const searchSeq = useRef(0)
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null)
  /* searchFiles via ref — the canvas passes an inline lambda that is a
   * NEW function every render; depending on it made onQueryChange a
   * new callback every render, which re-fired the menu's query effect,
   * reset the debounce, and re-ran the search on every render (the
   * "glitchy" file search). The ref keeps onQueryChange stable. */
  const searchFilesRef = useRef(searchFiles)
  useEffect(() => {
    searchFilesRef.current = searchFiles
  }, [searchFiles])

  const onQueryChange = useCallback((query: string) => {
    if (debounce.current) clearTimeout(debounce.current)
    if (!query.startsWith("@")) {
      setFiles(null)
      setFilesLoading(false)
      return
    }
    const term = query.slice(1).trim()
    const search = searchFilesRef.current
    if (!term || !search) {
      /* `@` alone (or no workspace) — menu shows its hint row */
      setFiles(term ? [] : null)
      setFilesLoading(false)
      return
    }
    setFilesLoading(true)
    const seq = ++searchSeq.current
    debounce.current = setTimeout(() => {
      void search(term)
        .then((hits) => {
          if (seq !== searchSeq.current) return
          setFiles(
            hits
              .map(fileItem)
              .filter((i): i is QuickAddItem => i !== null)
          )
          setFilesLoading(false)
        })
        .catch(() => {
          if (seq !== searchSeq.current) return
          setFiles([])
          setFilesLoading(false)
        })
    }, 150)
  }, [])

  /* a closed menu holds no query — drop pending state so the next
   * open starts in node mode, not on a stale @ search */
  useEffect(() => {
    if (!open) {
      setFiles(null)
      setFilesLoading(false)
      searchSeq.current++
      if (debounce.current) clearTimeout(debounce.current)
    }
  }, [open])

  /* pick → add_node + add_edge as ONE op batch (single undo entry);
   * a def with no socket facing the drag still lands, just unwired.
   * File rows carry `params` (the path) merged into the spawn. */
  const select = useCallback(
    (item: QuickAddItem) => {
      if (!open || !model) return
      const { ops, wired } = quickAddOps(
        model,
        open.from,
        item.def,
        open.flowPos,
        rid("n"),
        item.params
      )
      apply(ops)
      track("node_added", { kind: item.def.ref })
      /* bare spawns are unwired by design — only warn when a wire was
       * implied by the gesture but couldn't be built */
      if (open.from && !wired)
        toast.info("No connectable sockets — node added unconnected")
      setOpen(null)
    },
    [open, model, apply]
  )

  const close = useCallback(() => setOpen(null), [])

  return {
    open,
    items: rankItems(quickAddItems(custom ?? []), model, open?.from ?? null),
    loading: custom === null,
    files,
    filesLoading,
    onQueryChange,
    select,
    close,
    onConnectEnd,
    openAt,
  }
}
