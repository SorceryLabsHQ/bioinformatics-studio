/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/** Ball-and-stick glyph for molecular-structure attachment tiles —
 *  inline svg so it renders the same everywhere (no font/icon dep). */
export function MolGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
    >
      <circle cx="5" cy="5" r="2.4" />
      <circle cx="11.5" cy="8" r="1.8" />
      <circle cx="5.5" cy="11.5" r="1.6" />
      <path d="M7 6.3 9.9 7.5M9.9 9.3 7.2 10.7M5.2 7.4l.2 2.4" />
    </svg>
  )
}
