/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Line-level 3-way merge for save conflicts (diff3).
 *   base   — the buffer content we last knew on disk (our etag's content)
 *   ours   — what the user is saving
 *   theirs — what the disk currently holds
 * Disjoint edits merge silently ("clean"); overlapping hunks that differ
 * can't be auto-resolved — ours wins and the caller warns. */

import diff3Merge from "diff3"

export type MergeResult = { text: string; clean: boolean }

export function merge3(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { text: ours, clean: true }
  const chunks = diff3Merge(
    ours.split("\n"),
    base.split("\n"),
    theirs.split("\n")
  )
  const out: string[] = []
  let clean = true
  for (const c of chunks) {
    if ("ok" in c) out.push(...c.ok)
    else {
      clean = false
      out.push(...c.conflict.a) // ours wins on true overlap
    }
  }
  return { text: out.join("\n"), clean }
}
