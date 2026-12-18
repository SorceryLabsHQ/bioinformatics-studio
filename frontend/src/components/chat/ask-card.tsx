/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { CircleHelp, Loader2 } from "lucide-react"
import type { AgentAsk, AskAnswer } from "@/lib/api"

/** A question the turn can't continue without — options become
 *  one-click answers, free-form asks get a text row. Answer failures
 *  surface inline instead of reading as a silent deny. */
export function AskCard({
  ask,
  onAnswer,
}: {
  ask: AgentAsk
  onAnswer: (body: AskAnswer) => Promise<void>
}) {
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (answer: string) => {
    if (busy || !answer.trim()) return
    setBusy(true)
    setError(null)
    try {
      await onAnswer({ answer: answer.trim() })
    } catch (e) {
      setError(e instanceof Error ? e.message : "answer failed")
    } finally {
      setBusy(false)
    }
  }

  const options = (ask.options ?? []).map((o) =>
    typeof o === "string" ? o : (o.label ?? o.value ?? "")
  )

  return (
    <div className="rounded-md border border-blue-500/30 bg-blue-500/5 px-2.5 py-2 text-xs">
      <div className="flex items-start gap-1.5">
        <CircleHelp className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-400" />
        <div className="min-w-0 flex-1">
          <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
            {ask.question ?? "The agent needs an answer."}
          </div>
          {options.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {options.map((o) => (
                <button
                  key={o}
                  disabled={busy}
                  onClick={() => void submit(o)}
                  className="rounded border border-border bg-background px-2 py-0.5 text-micro hover:bg-accent disabled:opacity-50"
                >
                  {o}
                </button>
              ))}
            </div>
          )}
          <form
            className="mt-1.5 flex gap-1"
            onSubmit={(e) => {
              e.preventDefault()
              void submit(text)
            }}
          >
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={options.length ? "or type an answer…" : "answer…"}
              disabled={busy}
              className="h-6 min-w-0 flex-1 rounded border border-input bg-transparent px-1.5 text-micro outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
            />
            <button
              type="submit"
              disabled={busy || !text.trim()}
              className="h-6 shrink-0 rounded bg-primary px-2 text-micro text-primary-foreground disabled:opacity-40"
            >
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : "Reply"}
            </button>
          </form>
          {error && (
            <div className="mt-1 text-micro text-destructive">{error}</div>
          )}
        </div>
      </div>
    </div>
  )
}
