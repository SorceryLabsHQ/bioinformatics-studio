/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* ReviewCard — a survey prompt floating above the Help pill. There is
 * no built-in survey: the card renders ONLY when an admin-published
 * prompt comes back from getActiveReviewPrompt (review_prompts/{id}
 * in Labs). No Firebase session, no active prompt, or a failed fetch
 * all mean no card.
 *
 * Answers file into review_responses via submitReviewResponse. The
 * footer has three endings:
 *   "Remind me later" — snoozes 24h, recorded server-side
 *   "Cancel"          — dismisses the prompt for good, also server-side
 *   Submit            — files the response and retires the prompt
 * All three write users/{uid}/review_state/{prompt_id} through
 * dismissReviewPrompt / submitReviewResponse, so the decision follows
 * the user across devices. The local `ui.review.state` synced map is
 * only the instant-hide cache for this session — Firestore is
 * authoritative, and a new prompt id re-asks everyone. */

import { useEffect, useState } from "react"
import { Star, X } from "lucide-react"
import { toast } from "sonner"
import { BLogoIcon } from "@/components/b-logo-icon"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import type { ReviewPrompt, ReviewQuestion } from "@/lib/review-prompts"
import { api } from "@/lib/api"
import { firebaseIdToken } from "@/lib/firebase"
import { track } from "@/lib/posthog"
import { useSyncedValue } from "@/lib/setting-sync"
import { useAuth } from "@/stores/auth"

interface PromptState {
  /** presses of remind-me-later / cancel — informational, the
   *  Firestore copy is authoritative */
  dismissals: number
  /** local date of the last hide — same-day presses keep it hidden */
  last: string
  submitted?: boolean
  dismissed?: boolean
}

/** per-prompt dismiss/submit record — synced across windows/machines */
/** a published doc still has to look like a prompt — a malformed one
 *  fails closed (no card) rather than crashing the workbench */
function validPrompt(p: ReviewPrompt | null): ReviewPrompt | null {
  if (!p || typeof p.id !== "string" || !Array.isArray(p.questions)) return null
  const questions = p.questions.filter(
    (q) =>
      q &&
      typeof q.id === "string" &&
      typeof q.prompt === "string" &&
      (q.kind === "rating" ||
        q.kind === "text" ||
        (q.kind === "choice" && Array.isArray(q.options) && q.options.length >= 2))
  )
  return questions.length ? { ...p, questions } : null
}

function useReviewState(): [
  Record<string, PromptState>,
  (v: Record<string, PromptState>) => void,
] {
  const uid = useAuth((s) => s.user?.id)
  return useSyncedValue<Record<string, PromptState>>(
    "ui.review.state",
    `sorcery-review-state.${uid ?? "anon"}`,
    {},
    {
      parse: (v) => {
        const o = typeof v === "string" ? JSON.parse(v) : v
        return o && typeof o === "object" && !Array.isArray(o)
          ? (o as Record<string, PromptState>)
          : null
      },
      serialize: (v) => v,
    }
  )
}

function Stars({
  value,
  onPick,
}: {
  value: number
  onPick: (v: number) => void
}) {
  return (
    <div className="flex gap-1">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          aria-label={`${n} star${n > 1 ? "s" : ""}`}
          onClick={() => onPick(n)}
          className={`transition-colors ${
            n <= value ? "text-amber-400" : "text-muted-foreground/40 hover:text-muted-foreground"
          }`}
        >
          <Star
            className="h-5 w-5"
            fill={n <= value ? "currentColor" : "none"}
          />
        </button>
      ))}
    </div>
  )
}

function Question({
  q,
  value,
  onChange,
}: {
  q: ReviewQuestion
  value: string | number | undefined
  onChange: (v: string | number) => void
}) {
  return (
    <div className="space-y-2">
      <p className="text-sm">{q.prompt}</p>
      {q.kind === "rating" && (
        <Stars value={typeof value === "number" ? value : 0} onPick={onChange} />
      )}
      {q.kind === "choice" && (
        <div className="space-y-1">
          {q.options.map((opt) => (
            <button
              key={opt}
              type="button"
              onClick={() => onChange(opt)}
              className={`flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-sm transition-colors ${
                value === opt
                  ? "border-primary bg-accent"
                  : "border-border hover:bg-accent/60"
              }`}
            >
              <span
                className={`flex h-3.5 w-3.5 items-center justify-center rounded-full border ${
                  value === opt ? "border-primary" : "border-muted-foreground/50"
                }`}
              >
                {value === opt && (
                  <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                )}
              </span>
              {opt}
            </button>
          ))}
        </div>
      )}
      {q.kind === "text" && (
        <Textarea
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
          placeholder={q.placeholder}
          className="min-h-16 resize-none text-sm"
        />
      )}
    </div>
  )
}

export function ReviewCard() {
  const [state, setState] = useReviewState()
  const [prompt, setPrompt] = useState<ReviewPrompt | null>(null)
  const [visible, setVisible] = useState(false)
  const [answers, setAnswers] = useState<Record<string, string | number>>({})
  const [thanks, setThanks] = useState(false)

  /* the prompt comes only from the admin-published review_prompts
   * feed — no fallback: unsigned, unpublished, or unreachable all
   * render nothing */
  useEffect(() => {
    let live = true
    void firebaseIdToken()
      .then((t) => (t ? api.labsReviewPrompt(t) : { prompt: null }))
      .then((r) => live && setPrompt(validPrompt(r.prompt)))
      .catch(() => live && setPrompt(null))
    return () => {
      live = false
    }
  }, [])

  const today = new Date().toDateString()
  const st = prompt ? state[prompt.id] : undefined
  const retired = st?.submitted === true || st?.dismissed === true
  const snoozed = st?.last === today

  /* don't flash on boot — slide in a few seconds after the workbench
   * settles, like the tour's welcome offer */
  useEffect(() => {
    if (!prompt || retired || snoozed) return
    const t = window.setTimeout(() => setVisible(true), 4000)
    return () => window.clearTimeout(t)
  }, [prompt, retired, snoozed])

  if (!prompt || retired || snoozed || !visible) return null

  /** Record the hide on the user's Firestore doc (authoritative) and
   *  in the local cache (instant). "dismiss" retires the prompt for
   *  this user; "snooze" = remind me later, hidden for a day. */
  const hide = (action: "snooze" | "dismiss") => {
    setState({
      ...state,
      [prompt.id]: {
        dismissals: (st?.dismissals ?? 0) + 1,
        last: today,
        ...(action === "dismiss" ? { dismissed: true } : {}),
      },
    })
    setVisible(false)
    void firebaseIdToken()
      .then((t) => (t ? api.dismissReviewPrompt(prompt.id, action, t) : null))
      .catch(() => {
        /* server write failed — the local cache still hides it for
         * today; the prompt may come back next session, which beats
         * silently losing the user's choice */
      })
    track("review_dismissed", { prompt_id: prompt.id, action })
  }
  const snooze = () => hide("snooze")
  const dismiss = () => hide("dismiss")

  const submit = async () => {
    setState({ ...state, [prompt.id]: { dismissals: 0, last: today, submitted: true } })
    try {
      const token = await firebaseIdToken()
      if (!token) throw new Error("no firebase session")
      await api.submitReviewResponse(prompt.id, answers, token)
      track("review_submitted", { prompt_id: prompt.id })
      toast.success("Thanks for the feedback!")
    } catch {
      /* offline or local-only account — the answer still counts as
       * given, so the prompt retires rather than nagging */
    }
    setThanks(true)
    window.setTimeout(() => setVisible(false), 1600)
  }

  const requiredAnswered = prompt.questions.every(
    (q) => q.kind === "text" || answers[q.id] !== undefined
  )

  return (
    <div className="fixed bottom-14 left-14 z-30 w-80 animate-in slide-in-from-bottom-3 fade-in duration-300">
      <div className="rounded-2xl border border-border bg-popover p-4 shadow-lg">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <BLogoIcon className="h-4 w-4" />
            <span className="text-xs font-medium text-muted-foreground">
              {prompt.title}
            </span>
          </div>
          <button
            type="button"
            aria-label="Cancel review"
            onClick={dismiss}
            className="text-muted-foreground transition-colors hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {thanks ? (
          <p className="py-8 text-center text-sm">Thanks for the feedback!</p>
        ) : (
          <>
            <div className="mt-4 space-y-4">
              {prompt.questions.map((q) => (
                <Question
                  key={q.id}
                  q={q}
                  value={answers[q.id]}
                  onChange={(v) => setAnswers((a) => ({ ...a, [q.id]: v }))}
                />
              ))}
            </div>
            <div className="mt-4 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={snooze}
                className="text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                Remind me later
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={dismiss}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  Cancel
                </button>
                <Button size="sm" disabled={!requiredAnswered} onClick={() => void submit()}>
                  Submit
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
