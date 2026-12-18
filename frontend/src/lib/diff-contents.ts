/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* tabId → diff content. Kept in its own module so workbench can
 * register diffs without importing the Monaco-backed DiffView (which
 * must stay lazy — monaco is ~1.2MB). Ephemeral by design: diffs are
 * review artifacts; a rehydrated tab renders the "expired" state. */

export type DiffContent = {
  original: string
  modified: string
  originalLabel: string
  modifiedLabel: string
  path?: string
}

export const diffContents = new Map<string, DiffContent>()
