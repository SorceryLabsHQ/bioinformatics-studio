/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { ChevronRight, Loader2, ShieldAlert } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Input } from "@/components/ui/input"
import type { AgentAsk, AskAnswer, PermissionMode } from "@/lib/api"

const fmt = (v: unknown) =>
  typeof v === "string" ? v : JSON.stringify(v, null, 2)

/** A gated tool call awaiting approval — the card answers three
 *  questions before the user clicks anything: WHAT runs (tool +
 *  args), WHY it was stopped (gate reason), and what "always" actually
 *  grants (the exact pattern scope — an approval is persisted, not
 *  just remembered for this turn). Denial offers steering feedback;
 *  denying also sweeps any sibling asks for the session. */
export function PermissionCard({
  ask,
  mode,
  onAnswer,
}: {
  ask: AgentAsk
  mode: PermissionMode
  onAnswer: (body: AskAnswer) => Promise<void>
}) {
  const [denyOpen, setDenyOpen] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [busy, setBusy] = useState<"once" | "always" | "deny" | null>(null)
  const [error, setError] = useState<string | null>(null)

  const go = async (kind: "once" | "always" | "deny", body: AskAnswer) => {
    if (busy) return
    setBusy(kind)
    setError(null)
    try {
      await onAnswer(body)
    } catch (e) {
      // a stale/gone ask must read as a failure — never a silent deny
      setError(e instanceof Error ? e.message : "answer failed")
    } finally {
      setBusy(null)
    }
  }

  const patterns = ask.patterns ?? []
  const grantLabel = patterns.length
    ? `always allow ${ask.permission ?? ask.tool} matching ${patterns.join(", ")}`
    : `always allow ${ask.permission ?? ask.tool}`

  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2.5 text-xs shadow-sm">
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-500" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="font-mono font-medium text-foreground">
              {ask.tool}
            </span>
            <span className="text-muted-foreground">wants permission</span>
            <Badge
              variant="secondary"
              className="ml-auto h-4.5 px-1.5 text-micro font-normal capitalize"
            >
              {mode}
            </Badge>
          </div>
          {ask.reason && (
            <div className="mt-1 text-micro leading-relaxed text-muted-foreground">
              {ask.reason}
            </div>
          )}
          {ask.args !== undefined && (
            <Collapsible className="mt-1.5">
              <CollapsibleTrigger className="group flex items-center gap-1 text-micro text-muted-foreground transition-colors hover:text-foreground">
                <ChevronRight className="h-3 w-3 transition-transform group-data-[state=open]:rotate-90" />
                arguments
              </CollapsibleTrigger>
              <CollapsibleContent>
                <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border/60 bg-background/80 p-2 font-mono text-micro text-muted-foreground">
                  {fmt(ask.args)}
                </pre>
              </CollapsibleContent>
            </Collapsible>
          )}
          <div className="mt-2 flex items-center gap-1.5">
            <Button
              size="xs"
              disabled={busy !== null}
              onClick={() => void go("once", { approved: true })}
            >
              {busy === "once" && <Loader2 className="animate-spin" />}
              Allow once
            </Button>
            <Button
              size="xs"
              variant="outline"
              title={grantLabel}
              disabled={busy !== null}
              onClick={() => void go("always", { approved: true, always: true })}
            >
              {busy === "always" && <Loader2 className="animate-spin" />}
              Always
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => setDenyOpen(!denyOpen)}
              className="text-muted-foreground"
            >
              Deny…
            </Button>
          </div>
          {denyOpen && (
            <form
              className="mt-2 flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                void go("deny", { approved: false, message: feedback })
              }}
            >
              <Input
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                placeholder="why not? — steers the agent's next step"
                disabled={busy !== null}
                className="h-7 flex-1 text-micro"
              />
              <Button
                type="submit"
                size="xs"
                variant="destructive"
                disabled={busy !== null}
              >
                {busy === "deny" && <Loader2 className="animate-spin" />}
                Deny
              </Button>
            </form>
          )}
          {error && (
            <div className="mt-1.5 text-micro text-destructive">{error}</div>
          )}
        </div>
      </div>
    </div>
  )
}
