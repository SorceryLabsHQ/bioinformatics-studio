/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { cn } from "@/lib/utils"

export type LogLine = {
  ts: string
  level: "info" | "ok" | "warn" | "err"
  text: string
}

const LEVEL_COLOR: Record<LogLine["level"], string> = {
  ok: "text-green-400",
  warn: "text-yellow-400",
  err: "text-red-400",
  info: "text-foreground/80",
}

/** Parameterized log/code viewer — terminal-style rows with level colors.
 *  Callers pass font size / line height / timestamps / wrap; line colors
 *  come from the theme so accents and font-size settings apply. */
export function LogViewer({
  lines,
  fontSize = 12,
  lineHeight = 1.6,
  showTimestamp = true,
  wrap = false,
  className,
}: {
  lines: LogLine[]
  fontSize?: number
  lineHeight?: number
  showTimestamp?: boolean
  wrap?: boolean
  className?: string
}) {
  return (
    <div
      className={cn("overflow-auto font-mono", className)}
      style={{ fontSize, lineHeight }}
    >
      {lines.map((l, i) => (
        <div
          key={i}
          className={cn(
            "flex px-3",
            wrap ? "whitespace-pre-wrap" : "whitespace-pre"
          )}
        >
          {showTimestamp && (
            <span className="w-24 shrink-0 select-none text-muted-foreground/50">
              {l.ts}
            </span>
          )}
          <span className={LEVEL_COLOR[l.level]}>{l.text}</span>
        </div>
      ))}
    </div>
  )
}
