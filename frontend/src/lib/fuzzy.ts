/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Subsequence fuzzy matching — VS Code quick-open style.
 *
 * fuzzyMatch("sf", "Save File") → {score, indices:[0,5]} so callers can
 * rank AND highlight which characters matched. Spaces are stripped from
 * the query so "new fi" matches "New File" the way users actually type.
 * Matching is greedy left-to-right; the score rewards the things a
 * human means: exact/prefix hits, consecutive runs, word boundaries
 * ("/", " ", "-", "_", "."), and camelCase humps.
 */

export interface FuzzyMatch {
  /** higher is better; non-matches return null instead of a score */
  score: number
  /** indexes into `text` of the matched characters, ascending */
  indices: number[]
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = query.toLowerCase().replace(/\s+/g, "")
  if (!q) return { score: 0, indices: [] }
  const t = text.toLowerCase()

  // greedy leftmost match — also collects the highlight positions
  const indices: number[] = []
  let qi = 0
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      indices.push(ti)
      qi++
    }
  }
  if (qi < q.length) return null

  if (t === q) return { score: 1_000, indices }

  let score = 0
  let prev = -2
  for (const idx of indices) {
    score += 10
    if (idx === prev + 1) score += 15 // consecutive run
    if (idx === 0) {
      score += 20 // match opens the text
    } else {
      const before = text[idx - 1]
      if ("/\\ -_.".includes(before)) {
        score += 12 // word / path-segment boundary
      } else if (before === before.toLowerCase() && text[idx] === text[idx].toUpperCase()) {
        score += 8 // camelCase hump — "sf" hits Save**F**ile-style humps
      }
    }
    prev = idx
  }
  if (t.startsWith(q)) score += 30
  // tighter spreads and shorter texts win ties
  const spread = indices[indices.length - 1] - indices[0] + 1
  score -= spread * 0.5
  score -= (t.length - q.length) * 0.1
  return { score, indices }
}

/** Best of several candidate strings (label, alias keywords, path). */
export function fuzzyBest(
  query: string,
  candidates: (string | undefined)[],
): FuzzyMatch | null {
  let best: FuzzyMatch | null = null
  for (const c of candidates) {
    if (!c) continue
    const m = fuzzyMatch(query, c)
    if (m && (!best || m.score > best.score)) best = m
  }
  return best
}
