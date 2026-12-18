/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Cell text → parsed JSON when it IS a complete object/array
 * (truncated strings, scalars, plain text all stay icon-free). */
export function cellJsonValue(text: string): unknown | null {
  const t = text.trim()
  if (!/^[[{]/.test(t) || t.length > 200_000) return null
  try {
    const v: unknown = JSON.parse(t)
    return v !== null && typeof v === "object" ? v : null
  } catch {
    return null
  }
}
