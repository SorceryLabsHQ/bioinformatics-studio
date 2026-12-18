/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Synced user preference — the generic version of what appearance.ts
 * does for theme/accent. One hook keeps a value in lockstep across:
 *
 *   - this window's React state          (useState)
 *   - localStorage                        (fast boot read, offline fallback)
 *   - the user's backend settings store   (cross-machine truth)
 *   - every other window, live            (`storage` event + ws
 *                                          `settings.changed` push)
 *
 * Write path : state → localStorage → api.setSetting → ws push fans out.
 * Read path  : localStorage at init; backend wins once hydrated.
 * Clear path : write(null) → localStorage.removeItem + backend value null.
 *
 * `parse` receives either a localStorage string (JSON-encoded or legacy
 * bare value) or the raw JSON value from the ws event — normalize both.
 */

import { useEffect, useRef, useState } from "react"
import { api } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"

export type SyncedOpts<T> = {
  /** raw localStorage string OR ws-carried JSON value → T (null = invalid
   *  / treat as cleared) */
  parse: (raw: unknown) => T | null
  /** T → JSON-friendly shape stored in backend + localStorage */
  serialize: (v: T) => unknown
}

export function useSyncedValue<T>(
  settingKey: string,
  lsKey: string,
  initial: T,
  opts: SyncedOpts<T>,
): [T, (v: T | null) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(lsKey)
      if (raw == null) return initial
      return opts.parse(raw) ?? initial
    } catch {
      return initial
    }
  })
  // latest opts without re-subscribing on every render
  const optsRef = useRef(opts)
  optsRef.current = opts

  const persist = (v: T | null) => {
    try {
      if (v === null) localStorage.removeItem(lsKey)
      else localStorage.setItem(lsKey, JSON.stringify(optsRef.current.serialize(v)))
    } catch {}
    api
      .setSetting(settingKey, v === null ? null : optsRef.current.serialize(v))
      .catch(() => {})
  }

  const write = (v: T | null) => {
    setValue(v ?? initial)
    persist(v)
  }

  // remote channels: other windows (storage) + backend push (ws)
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== lsKey) return
      const p = e.newValue == null ? null : optsRef.current.parse(e.newValue)
      setValue(p ?? initial)
    }
    const unWs = subscribeWs((ev) => {
      if (ev.type !== "settings.changed") return
      const d = ev.data as { key: string; value: unknown; scope?: string }
      if (d.key !== settingKey || d.scope === "workspace") return
      const p = d.value == null ? null : optsRef.current.parse(d.value)
      setValue(p ?? initial)
      try {
        if (p === null) localStorage.removeItem(lsKey)
        else
          localStorage.setItem(lsKey, JSON.stringify(optsRef.current.serialize(p)))
      } catch {}
    })
    window.addEventListener("storage", onStorage)
    return () => {
      window.removeEventListener("storage", onStorage)
      unWs()
    }
    // initial is a render-time fallback, not a subscription input
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingKey, lsKey])

  // hydrate: backend wins over stale localStorage (cross-machine truth)
  useEffect(() => {
    let live = true
    api
      .getSetting(settingKey)
      .then((r) => {
        if (!live || r.value === undefined || r.value === null) return
        const p = optsRef.current.parse(r.value)
        if (p === null) return
        setValue(p)
        try {
          localStorage.setItem(lsKey, JSON.stringify(optsRef.current.serialize(p)))
        } catch {}
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [settingKey, lsKey])

  return [value, write]
}
