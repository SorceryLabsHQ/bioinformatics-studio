/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import { api } from "@/lib/api"

/* Fetches a package icon through the authed proxy as a blob → object URL.
 * `bust` increments to refetch after an upload.

 * Icons are cached module-wide for ICON_TTL_MS — a Browse grid mounts a
 * hook per card, so without this every render re-downloads every icon
 * through the hub proxy. Object URLs outlive their consumer on purpose
 * (a cached URL may be reused by the next mount); `bust` drops the entry. */

const ICON_TTL_MS = 300_000
const _iconCache = new Map<string, { at: number; url: string | null }>()

export function useHubIcon(id: string | null, bust = 0): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let dead = false
    if (!id) {
      setUrl(null)
      return
    }
    const key = `hub:${id}`
    if (bust) _iconCache.delete(key)
    const hit = _iconCache.get(key)
    if (hit && Date.now() - hit.at < ICON_TTL_MS) {
      setUrl(hit.url)
      return
    }
    api.hubPackageIcon(id)
      .then((u) => {
        _iconCache.set(key, { at: Date.now(), url: u })
        if (!dead) setUrl(u)
      })
      .catch(() => {
        if (!dead) setUrl(null)
      })
    return () => {
      dead = true
    }
  }, [id, bust])
  return url
}

/* Same blob dance for local draft icons — they live in the user's own
 * store, not the registry. */
export function useLocalIcon(name: string | null, bust = 0): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let dead = false
    if (!name) {
      setUrl(null)
      return
    }
    const key = `local:${name}`
    if (bust) _iconCache.delete(key)
    const hit = _iconCache.get(key)
    if (hit && Date.now() - hit.at < ICON_TTL_MS) {
      setUrl(hit.url)
      return
    }
    api.hubLocalIcon(name)
      .then((u) => {
        _iconCache.set(key, { at: Date.now(), url: u })
        if (!dead) setUrl(u)
      })
      .catch(() => {
        if (!dead) setUrl(null)
      })
    return () => {
      dead = true
    }
  }, [name, bust])
  return url
}
