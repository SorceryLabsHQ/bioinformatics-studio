/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/** "15 min ago" style timestamps.

 *  Backend rows stamp created_at/last_activity with SQLite
 *  datetime('now') — UTC, but formatted "YYYY-MM-DD HH:MM:SS" with
 *  no tz marker. A bare `new Date(...)` would read that as LOCAL
 *  time and skew every "ago" by the machine's offset, so normalize
 *  to ISO + 'Z' before parsing. */

export function parseDbTime(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`)
  const ms = t.getTime()
  return Number.isNaN(ms) ? null : ms
}

export function relativeTime(iso: string | null | undefined): string {
  const ms = parseDbTime(iso)
  if (ms == null) return ""
  const secs = (Date.now() - ms) / 1000
  if (secs < 60) return "just now"
  const mins = Math.floor(secs / 60)
  if (mins < 60) return mins === 1 ? "1 min ago" : `${mins} mins ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return hrs === 1 ? "1 hour ago" : `${hrs} hours ago`
  const days = Math.floor(hrs / 24)
  if (days === 1) return "yesterday"
  if (days < 30) return `${days} days ago`
  const months = Math.floor(days / 30)
  if (months < 12)
    return months === 1 ? "1 month ago" : `${months} months ago`
  const years = Math.floor(months / 12)
  return years === 1 ? "1 year ago" : `${years} years ago`
}

/* "4.2s" under ten, whole seconds to a minute, "1m 3s" past it —
 * durations (token stats, tool runtimes), not wall-clock ages */
export function fmtSecs(ms: number): string {
  const s = ms / 1000
  if (s < 10) return `${s.toFixed(1)}s`
  if (s < 60) return `${Math.round(s)}s`
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
}
