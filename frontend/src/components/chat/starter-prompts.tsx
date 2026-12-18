/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { ComponentType } from "react"
import { FileText, GitBranch } from "lucide-react"
import { BLogoIcon } from "@/components/b-logo-icon"
import { cn } from "@/lib/utils"

const PROMPTS: {
  icon: ComponentType<{ className?: string }>
  iconCls?: string
  text: string
}[] = [
  { icon: FileText, text: "Summarize what's in the open file" },
  { icon: GitBranch, text: "Explain this pipeline end to end" },
  /* the logo renders 1.35× its box — a smaller box keeps it level
   * with the lucide icons beside it */
  { icon: BLogoIcon, iconCls: "h-3 w-3", text: "What can you do in this studio?" },
]

/** First-run suggestion cards — a concrete answer to the empty-state
 *  "what do I even ask" problem. Each pick sends the prompt verbatim;
 *  the composer stays clean. */
export function StarterPrompts({
  onPick,
}: {
  onPick: (text: string) => void
}) {
  return (
    <div className="flex flex-col gap-1.5">
      {PROMPTS.map(({ icon: Icon, iconCls, text }) => (
        <button
          key={text}
          onClick={() => onPick(text)}
          className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:bg-accent/60 hover:text-foreground"
        >
          <Icon className={cn("h-3.5 w-3.5 shrink-0", iconCls)} />
          {text}
        </button>
      ))}
    </div>
  )
}
