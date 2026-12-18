/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* HelpMenu — the floating "Help" pill at the bottom-left of the
 * workbench (parked beside the rail, so it never covers the rail
 * buttons). Opens a card that fans out into sub-views:
 *   Get Started        → the TUTORIALS catalog as a submenu
 *   Ask a question     → users/{uid}/feedback (kind "question") via the
 *                        Labs submitFeedback callable — the admin
 *                        support inbox answers these, not the agent
 *   Request a feature/package → same feedback path, "feature" kind
 *   Reach out          → same feedback path, "reach" kind
 * All three mailto-fallback when there's no Firebase session.
 * Every exit routes through the same stores/endpoints a user would
 * reach directly — nothing here is a private path. */

import { useEffect, useState, type FormEvent, type ReactNode } from "react"
import {
  ChevronLeft,
  ChevronRight,
  Heart,
  Lightbulb,
  Mail,
  MessageCircle,
  X,
  type LucideIcon,
} from "lucide-react"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "sonner"
import { BLogoIcon } from "@/components/b-logo-icon"
import { startTutorial, TUTORIALS } from "@/components/tour/tutorials"
import { SUPPORT_EMAIL } from "@/lib/config"
import { api } from "@/lib/api"
import { track } from "@/lib/posthog"
import { firebaseIdToken } from "@/lib/firebase"
import { useAuth } from "@/stores/auth"

type View = "menu" | "tutorials" | "ask" | "feature" | "reach"

const VIEW_TITLES: Record<Exclude<View, "menu">, string> = {
  tutorials: "Get Started",
  ask: "Ask a question",
  feature: "Request a feature or package",
  reach: "Reach out",
}

function daypart(): string {
  const h = new Date().getHours()
  return h < 12 ? "Morning" : h < 18 ? "Afternoon" : "Evening"
}

function MenuRow({
  icon: Icon,
  tint,
  label,
  onClick,
}: {
  icon: LucideIcon
  tint: string
  label: string
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors hover:bg-accent"
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted">
        <Icon className={`h-3.5 w-3.5 ${tint}`} />
      </span>
      <span className="flex-1">{label}</span>
      <ChevronRight className="h-4 w-4 text-muted-foreground" />
    </button>
  )
}

/* the sub-view forms share one shape: a textarea + send button whose
 * submit hands the text to `onSend` */
function MessageForm({
  placeholder,
  onSend,
}: {
  placeholder: string
  onSend: (text: string) => void
}) {
  const [text, setText] = useState("")
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (text.trim()) onSend(text.trim())
  }
  return (
    <form onSubmit={submit} className="space-y-2 px-4 pb-4">
      <Textarea
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        className="min-h-24 resize-none text-sm"
      />
      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={!text.trim()}>
          Send
        </Button>
      </div>
    </form>
  )
}

/** mailto draft — the fallback when there's no Firebase session (local
 *  account) or the feedback call fails */
function mailto(subject: string, body: string) {
  window.location.href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(
    subject
  )}&body=${encodeURIComponent(body)}`
}

/** what the client declares about itself — the callable records it
 *  next to the request's own ip/geo */
function clientContext() {
  return {
    app: "sorcery-studio",
    platform: navigator.platform,
    locale: navigator.language,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
}

export function HelpMenu() {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>("menu")
  const username = useAuth((s) => s.user?.username)
  const firebaseUid = useAuth((s) => s.user?.firebase_uid)
  /* the greeting prefers the real name: profile display_name first —
   * for a linked account that never set one, the canonical Labs
   * doc.name — the handle is only a last resort */
  const [displayName, setDisplayName] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void api
      .profile()
      .then(async (p) => {
        if (!live) return
        if (p.display_name) {
          setDisplayName(p.display_name)
          return
        }
        if (!firebaseUid) return
        const t = await firebaseIdToken().catch(() => null)
        const labs = t ? await api.labsProfile(t).catch(() => null) : null
        const n = labs?.doc?.name
        if (live && typeof n === "string" && n) setDisplayName(n)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [firebaseUid])
  const name = displayName
    ? displayName
    : username
      ? username.charAt(0).toUpperCase() + username.slice(1)
      : "there"
  const close = () => setOpen(false)

  /* question / feature / reach-out: file into the Labs feedback
   * collection — the admin support inbox answers them by mail. When
   * there's no Sorcery account session, draft a mail instead. */
  const sendFeedback =
    (kind: "question" | "feature" | "reach") => async (text: string) => {
      try {
        const token = await firebaseIdToken()
        if (!token) throw new Error("no firebase session")
        await api.submitFeedback(
          { kind, message: text, context: clientContext() },
          token
        )
        track("feedback_sent", { kind })
        toast.success("Sent — thank you!")
      } catch {
        mailto(
          kind === "feature"
            ? "Sorcery Studio feature/package request"
            : kind === "question"
              ? "Sorcery Studio question"
              : "Sorcery Studio",
          text
        )
      }
      close()
    }

  let body: ReactNode
  if (view === "menu") {
    body = (
      <>
        <div className="px-5 pb-4 pt-5">
          <p className="text-muted-foreground">
            {daypart()} {name}.
          </p>
          <p className="text-xl font-medium">How can we help?</p>
        </div>
        <nav className="space-y-1 px-2 pb-3">
          <MenuRow
            icon={Heart}
            tint="text-rose-400"
            label="Get Started"
            onClick={() => setView("tutorials")}
          />
          <MenuRow
            icon={MessageCircle}
            tint="text-sky-400"
            label="Ask a question"
            onClick={() => setView("ask")}
          />
          <MenuRow
            icon={Lightbulb}
            tint="text-amber-400"
            label="Request a feature or package"
            onClick={() => setView("feature")}
          />
          <MenuRow
            icon={Mail}
            tint="text-violet-400"
            label="Reach out"
            onClick={() => setView("reach")}
          />
        </nav>
      </>
    )
  } else if (view === "tutorials") {
    body = (
      <nav className="space-y-1 px-2 pb-3 pt-1">
        {TUTORIALS.map((t) => (
          <MenuRow
            key={t.id}
            icon={t.icon}
            tint="text-rose-400"
            label={t.title}
            onClick={() => {
              startTutorial(t.id)
              close()
            }}
          />
        ))}
      </nav>
    )
  } else {
    body = (
      <div className="pt-2">
        <MessageForm
          placeholder={
            view === "ask"
              ? "Ask about a feature, a workflow, an error…"
              : view === "feature"
                ? "Describe the feature or package you'd like…"
                : "Say hi — what's on your mind?"
          }
          onSend={sendFeedback(
            view === "ask" ? "question" : view === "feature" ? "feature" : "reach"
          )}
        />
      </div>
    )
  }

  return (
    <div className="fixed bottom-4 left-14 z-40">
      <Popover
        open={open}
        onOpenChange={(v) => {
          setOpen(v)
          if (!v) setView("menu")
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            data-tour="help"
            aria-label="Help"
            className="rounded-full border border-border bg-popover/90 px-4 py-1.5 text-xs font-medium shadow-md backdrop-blur transition-colors hover:bg-accent"
          >
            Help
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={10}
          className="w-80 rounded-2xl border border-border p-0"
        >
          <div className="flex items-center justify-between px-4 pt-4">
            {/* same B mark the chat rail item wears — bare, no tile */}
            <BLogoIcon className="h-6 w-6" />
            <button
              type="button"
              aria-label="Close"
              onClick={close}
              className="text-muted-foreground transition-colors hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          {view !== "menu" && (
            <button
              type="button"
              onClick={() => setView("menu")}
              className="flex items-center gap-1 px-4 pb-1 pt-3 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              {VIEW_TITLES[view]}
            </button>
          )}
          {body}
        </PopoverContent>
      </Popover>
    </div>
  )
}
