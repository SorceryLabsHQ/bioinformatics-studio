/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { Markdown } from "./markdown"

/** The in-flight assistant reply — same bubble as a persisted
 *  assistant row plus a caret while tokens land. The bubble drops the
 *  moment `agent.message` persists the row (same text, one render
 *  path, no duplication). */
export function StreamingText({ text }: { text: string }) {
  if (!text) return null
  return (
    <div className="flex flex-col items-start">
      <div className="max-w-full rounded-lg px-2.5 py-1.5 text-xs leading-relaxed text-foreground">
        <Markdown text={text} />
        <span
          aria-hidden
          className="ml-0.5 inline-block h-3 w-1 animate-pulse rounded-[1px] bg-foreground/50 align-text-bottom"
        />
      </div>
    </div>
  )
}
