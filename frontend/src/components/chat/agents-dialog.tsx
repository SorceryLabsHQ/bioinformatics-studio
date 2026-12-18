/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* AgentsDialog — the agents surface opened from the composer's
 * chat-logo icon. Inner "Agents"/"Settings" tabs like the
 * knowledge/provenance surfaces. The Agents tab lists created
 * agents on the left; the right column is either the selected
 * agent's spec or — once "Create agent" is pressed — the create
 * form: name, plain-language instructions (with bioinformatics
 * presets), trigger (manual/schedule/watch), context paths, and
 * an autonomy mode. All client-side until the routines backend
 * lands. */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import {
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Dices,
  Hourglass,
  Loader2,
  FolderOpen,
  FolderSearch,
  Cpu,
  Hand,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  Search,
  Send,
  SkipForward,
  Smile,
  Sparkles,
  Trash2,
  Wand2,
  Webhook,
  XCircle,
  Zap,
  type LucideIcon,
} from "lucide-react"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Switch } from "@/components/ui/switch"
import { Separator } from "@/components/ui/separator"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { BLogoIcon } from "@/components/b-logo-icon"
import { Markdown } from "./markdown"
import { AgentAvatar } from "@/lib/avatar"
import { cn } from "@/lib/utils"
import {
  useAgents,
  resolveScheduleText,
  describeDetail,
  scheduleDetailFromText,
  toSpec,
  triggerText,
  type AgentTrigger,
  type Agent,
} from "@/stores/agents"
import {
  api,
  type RoutineRun,
  type RoutineApproval,
  type RoutineCompileResult,
} from "@/lib/api"
import { useChat } from "@/stores/chat"
import { useAuth } from "@/stores/auth"
import { usePlan, isPaidPlan } from "@/lib/plan"
import { AgentsEngineSettings } from "./agents-engine-settings"

/* one click fills instructions + the sensible trigger — the kinds
 * of jobs a drug-discovery / bioinformatics agent actually runs */
/* one is offered at random when the create form opens — a suggestion,
 * not a commitment; the field stays editable */
const NAME_POOL = [
  "Lumi", "Mochi", "Kiko", "Miso", "Nori", "Piko", "Bibi", "Tofu", "Mimi",
  "Zuzu", "Merlin", "Wisp", "Rune", "Fable", "Pixie", "Elio", "Hexi",
  "Astra", "Nyx", "Soli", "Tinker", "Pippin", "Fizz", "Niblet", "Broom",
  "Mallow", "Sprout", "Dobby", "Pebble", "Tilly", "Nova", "Echo", "Orbi",
  "Zeno", "Vexa", "Auri", "Nexo", "Kyro", "Lyra", "Onyx", "Moon Bean",
  "Tiny Rune", "Star Dust", "Magic Miso", "Cloud Pixie", "Cozy Wisp",
  "Pixel Witch", "Dream Byte", "Little Nova", "Spell Buddy",
]

const TRIGGERS: {
  key: AgentTrigger
  label: string
  hint: string
  icon: typeof Play
}[] = [
  { key: "manual", label: "Manual", hint: "You start each run", icon: Play },
  {
    key: "schedule",
    label: "On a schedule",
    hint: "Fires on a timer — hourly, daily, weekly…",
    icon: Clock,
  },
  {
    key: "watch",
    label: "Watch a folder",
    hint: "Fires on new files landing there",
    icon: FolderSearch,
  },
  {
    key: "mention",
    label: "When @-mentioned",
    hint: "Fires when you @-mention it in chat",
    icon: Sparkles,
  },
]

/* quick-fill schedules — the backend parses free text into
   interval|daily|weekly rows; these are just the common ones */
const SCHEDULE_CHIPS = [
  "every hour",
  "every 2 hours",
  "mornings 8:00",
  "weekdays 9:00",
  "weekly",
]

/* secondary event subscriptions — the trigger is the main hook;
   these are extra events it also reacts to (pipeline state, chat
   mentions, file saves anywhere in context). Keys are the backend's
   snake_case hook kinds — labels stay display-only, and "New file"
   reads distinct from the watch trigger */
const HOOKS = [
  { key: "file_created", label: "New file" },
  { key: "run_finished", label: "Run finished" },
  { key: "run_failed", label: "Run failed" },
  { key: "chat_mention", label: "Mentioned in chat" },
] as const

/* run status → badge look: an icon and a tint, matching the shadcn
 * success/destructive/secondary vocabulary */
const RUN_STATUS: Record<string, { icon: LucideIcon; cls: string }> = {
  completed: {
    icon: CheckCircle2,
    cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-500",
  },
  failed: {
    icon: XCircle,
    cls: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  cancelled: {
    icon: XCircle,
    cls: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  interrupted: {
    icon: XCircle,
    cls: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  running: {
    icon: Loader2,
    cls: "border-primary/40 bg-primary/10 text-primary",
  },
  queued: {
    icon: Clock,
    cls: "border-primary/40 bg-primary/10 text-primary",
  },
  awaiting_approval: {
    icon: Hourglass,
    cls: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-500",
  },
  skipped: { icon: SkipForward, cls: "text-muted-foreground" },
  overlap_skipped: { icon: SkipForward, cls: "text-muted-foreground" },
}

/* "2m ago" for the list; the full stamp lives in the title */
const runWhen = (ts?: number) => {
  if (!ts) return ""
  const s = Math.max(0, Date.now() / 1000 - ts)
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`
  return new Date(ts * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  })
}

type ChatTurn = {
  role: "assistant" | "user"
  text: string
  questions?: RoutineCompileResult["questions"]
  /** a failed pass — rendered with Retry, never sent to the model */
  error?: boolean
}

/* flat label → text view of a compiled spec — used to tell which
 * settings a chat turn changed (labels match the preview rows) */
const specSummary = (
  s: RoutineCompileResult["spec"]
): Record<string, string> => ({
  Trigger:
    s.trigger_kind === "watch"
      ? `watch ${String(s.trigger_detail.path ?? "")}`
      : s.trigger_kind === "schedule"
        ? `schedule ${describeDetail(s.trigger_detail)}`
        : s.trigger_kind,
  Context: s.context.join(", "),
  "Can write": (s.write_zone ?? []).join(", "),
  Hooks: s.hooks.map((h) => h.kind).join(", "),
  Autonomy: s.mode,
  Cooldown: String(s.cooldown_s),
  Personality: s.personality ?? "",
})

/* compile a spec draft from the instructions — deterministic keyword
 * parsing for now; the routines backend replaces this with the §13
 * parse endpoint (free text → structured trigger/schedule/hooks plus
 * a confirmation echo). Autonomy is not inferred here — the compile
 * endpoint owns mode/write_zone (auto-in-zone by default), so this
 * fallback never carries the choice. */
function suggestSpec(text: string): {
  trigger: AgentTrigger | null
  detail: string
  context: string
  hooks: string[]
  /** schedule-ish text left over after the primary phrase — the spec
   *  only carries one schedule, so the rest surfaces as a warning
   *  rather than silently dropping ("every hour, monday and every
   *  hour on tuesday" only honors the first clause) */
  ambiguous: string | null
} {
  const paths = text.match(/[\w.~-]+\/[\w./~-]+/g) ?? []

  const sched = (
    text.match(
      /\bevery\s+(?:\w+\s+)?(?:second|minute|min|hour|hr|day|week|month|morning|afternoon|evening|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekday|weekend)s?\b(?:\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?/i
    ) ??
    text.match(
      /\b(?:each\s+)?(?:daily|nightly|weekly|hourly|monthly|overnight|weekdays?|weekends?|mornings?|afternoons?|evenings?)\b(?:\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?/i
    ) ??
    text.match(/\bat\s+\d{1,2}:\d{2}\s*(?:am|pm)?\b/i)
  )?.[0]
  const watchHit =
    /\bwatch(?:es|ing)?\b|\bmonitor(?:s|ing)?\b/i.test(text) ||
    /\bnew\s+[\w-]+s?\b[^.,;\n]*\b(?:appear|land|drop|arrive)s?\b/i.test(
      text
    ) ||
    /\bnew\s+[\w-]+s?\b[^.,;\n]*?\bin\s+[\w.~-]+\//i.test(text) ||
    /\b(?:appear|land|drop|arrive)s?\s+in\b/i.test(text)
  const fileish =
    /\bnew\s+[\w-]+s?\b[^.,;\n]*\b(?:appear|land|drop|arrive|creat(?:e|ed))\b/i.test(
      text
    )

  const hooks = new Set<string>()
  if (/\b(?:runs?|pipelines?|jobs?)\s+(?:finish|complete|succeed)/i.test(text))
    hooks.add("run_finished")
  if (/\b(?:fail|failure|error|crash)/i.test(text)) hooks.add("run_failed")
  if (/\b(?:mention|ping|@|ask me)/i.test(text)) hooks.add("chat_mention")

  let trigger: AgentTrigger | null = null
  let detail = ""
  if (sched) {
    trigger = "schedule"
    detail = sched.trim()
  } else if (watchHit) {
    trigger = "watch"
    detail = paths[0] ?? "" // the watched path, not the phrase
  }
  /* file_created is redundant when watch is already the trigger —
     same event, different knob */
  if (fileish && trigger !== "watch") hooks.add("file_created")

  let ambiguous: string | null = null
  if (sched) {
    const rest = text.replace(sched, " ")
    const left = rest.match(
      /\b(?:every|each|daily|nightly|weekly|hourly|monthly|overnight|weekdays?|weekends?|mornings?|afternoons?|evenings?|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b[^.;]*/i
    )
    if (left) {
      ambiguous = left[0].trim()
      /* the leftover cadence text still feeds the parser — "every
       * hour, monday and every hour on tuesday" compiles the whole
       * clause into weekly_interval, and the warning marks it */
      detail = `${sched}, ${ambiguous}`
    }
  }

  return {
    trigger,
    detail,
    context: paths.filter((p) => p !== detail).join(", "),
    hooks: [...hooks],
    ambiguous,
  }
}

function Skeleton() {
  return (
    <div className="animate-pulse space-y-6 p-6">
      <div className="space-y-2">
        <div className="h-5 w-48 rounded bg-muted" />
        <div className="h-3 w-72 rounded bg-muted/70" />
      </div>
      <div className="space-y-2">
        <div className="h-3 w-full rounded bg-muted/70" />
        <div className="h-3 w-full rounded bg-muted/70" />
        <div className="h-3 w-2/3 rounded bg-muted/70" />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <div className="h-24 rounded-md bg-muted/50" />
        <div className="h-24 rounded-md bg-muted/50" />
      </div>
      <div className="space-y-2">
        <div className="h-3 w-1/3 rounded bg-muted/70" />
        <div className="h-16 w-full rounded-md bg-muted/50" />
      </div>
    </div>
  )
}

export function AgentsDialog({
  trigger,
  open,
  onOpenChange,
  autoCreate,
}: {
  /** local-open path (the composer's icon) — omit when the dialog is
   *  driven externally via `open` */
  trigger?: ReactNode
  /** controlled open — the global instance reads the ui store so the
   *  command palette / deep links can open it without a trigger */
  open?: boolean
  onOpenChange?: (v: boolean) => void
  /** land straight in the create form on open */
  autoCreate?: boolean
}) {
  const agents = useAgents((s) => s.agents)
  const selected = useAgents((s) => s.selected)
  const add = useAgents((s) => s.add)
  const update = useAgents((s) => s.update)
  const select = useAgents((s) => s.select)
  const toggle = useAgents((s) => s.toggle)
  const setFreshChatMode = useAgents((s) => s.setFreshChat)
  const load = useAgents((s) => s.load)
  const fireRun = useAgents((s) => s.run)
  const fetchRuns = useAgents((s) => s.runs)
  const addSpec = useAgents((s) => s.addSpec)
  const removeAgent = useAgents((s) => s.remove)

  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [instructions, setInstructions] = useState("")
  const [personality, setPersonality] = useState("")
  const [trig, setTrig] = useState<AgentTrigger>("manual")
  const [detail, setDetail] = useState("")
  const [context, setContext] = useState("")
  const [model, setModel] = useState("")
  const [freshChat, setFreshChat] = useState(false)
  /* agent-avatar seed — "" means "derive from the name"; the dice
   * button re-rolls it, a name edit re-derives it while it's unset */
  const [avatarSeed, setAvatarSeed] = useState("")
  const [hooks, setHooks] = useState<string[]>([])
  /* unattended does not mean ungated — write-zone autonomy + durable approvals */
  /* structured spec parts a compile pass applied in edit — the raw
   * trigger detail and hooks ride back to save losslessly (the rail's
   * text fields can't carry weekly tz or watch settle/condition) */
  const [compiledRaw, setCompiledRaw] = useState<{
    triggerRaw: Record<string, unknown>
    hooksRaw: Agent["hooksRaw"]
    cooldown_s: number
  } | null>(null)
  const [cooldown, setCooldown] = useState("60")
  /* create flow is two steps — describe the job, then review the
   * compiled settings card and approve it (edit stays single-page) */
  const [step, setStep] = useState<"describe" | "review">("describe")
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  /* the clarification chat — the description textarea is the first
   * message; the model's questions and the user's replies follow */
  const [thread, setThread] = useState<ChatTurn[]>([])
  const [draft, setDraft] = useState("")
  const chatting = thread.length > 0
  /* settings the latest chat turn changed — flagged in the live panel */
  const [changed, setChanged] = useState<string[]>([])
  const endRef = useRef<HTMLDivElement>(null)
  const defaultModel = useChat((s) => s.defaultModel)
  const [runRows, setRunRows] = useState<RoutineRun[]>([])
  const [expandedRun, setExpandedRun] = useState<string | null>(null)
  const [runQuery, setRunQuery] = useState("")
  const [pending, setPending] = useState<RoutineApproval[]>([])
  const [running, setRunning] = useState(false)
  /* two-step delete — the agent, its runs, approvals, chat tab and
   * watch state all go; a single stray click shouldn't do that. The
   * armed state is keyed to the agent's id so switching agents
   * disarms it without an effect. */
  const [confirmDelFor, setConfirmDelFor] = useState<string | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  /* the schedule box on the review step — free text, parsed on type */
  const [schedText, setSchedText] = useState("")
  /* the LLM-compiled proposal — review renders THIS spec when set;
   * its questions feed the chat above */
  const [compiledLLM, setCompiledLLM] =
    useState<RoutineCompileResult | null>(null)
  const [compiling, setCompiling] = useState(false)
  const [compileNote, setCompileNote] = useState<string | null>(null)
  const models = useChat((s) => s.models)
  /* free plans arm only zero-cost models — same rule as the chat
   * picker; the armed value stays so the select can display it */
  const plan = usePlan(useAuth((s) => s.user?.firebase_uid))
  const usableModels = isPaidPlan(plan)
      ? models
      : models.filter(
          (m) => m.free !== false || m.name === (model || defaultModel)
        )

  /* hydrate the roster from the routines API when the dialog opens */
  useEffect(() => {
    void load()
  }, [load])

  /* run history + pending approvals follow the selected agent, and
   * refresh while it is open — runs finish and approvals appear in the
   * background, with no click to prompt a reload */
  useEffect(() => {
    if (!selected) return
    let dead = false
    const refresh = () =>
      Promise.all([fetchRuns(selected), api.routine(selected)])
        .then(([r, d]) => {
          if (dead) return
          setRunRows(r)
          setPending(d.pending_approvals)
        })
        .catch(() => {
          if (dead) return
          setRunRows([])
          setPending([])
        })
    void refresh()
    const t = setInterval(() => void refresh(), 5000)
    return () => {
      dead = true
      clearInterval(t)
    }
  }, [selected, fetchRuns])

  const trimmed = name.trim()
  const sel = agents.find((a) => a.id === selected)
  const confirmDel = sel != null && confirmDelFor === sel.id

  /* create mode compiles the spec from the instructions — explicit
     picks (preset-set trigger/detail/context/hooks) fill whatever the
     text didn't express. The review card then shows exactly what the
     POST carries, never a silently different spec */
  const compiled = useMemo(() => {
    const s = suggestSpec(instructions)
    return {
      trigger:
        s.trigger ?? (trig !== "manual" ? trig : null),
      detail: s.detail || detail.trim(),
      context: s.context || context.trim(),
      hooks: [...new Set([...s.hooks, ...hooks])],
      ambiguous: s.ambiguous,
    }
  }, [instructions, trig, detail, context, hooks])
  const watchable = compiled.trigger === "watch" && compiled.detail !== ""
  /* the effective spec — the LLM proposal when one exists, else the
   * local heuristic compile. The card shows exactly what the POST
   * carries either way */
  const llmSpec = compiledLLM?.spec
  const effTrig: AgentTrigger | null = llmSpec
    ? (llmSpec.trigger_kind as AgentTrigger)
    : watchable
      ? "watch"
      : (compiled.trigger ?? "manual")
  const effDetail = llmSpec
    ? llmSpec.trigger_kind === "watch"
      ? String(llmSpec.trigger_detail.path ?? "")
      : llmSpec.trigger_kind === "schedule"
        ? describeDetail(llmSpec.trigger_detail)
        : ""
    : watchable
      ? compiled.detail
      : compiled.trigger === "schedule"
        ? resolveScheduleText(compiled.detail)
        : ""
  const effContext = llmSpec
    ? llmSpec.context.join(", ")
    : compiled.context
  const effHooks = llmSpec ? llmSpec.hooks.map((h) => h.kind) : compiled.hooks
  /* full autonomy by default — the bot runs on its own */
  const effCooldown = llmSpec
    ? llmSpec.cooldown_s
    : watchable
      ? 60
      : 0
  const effTrigRow =
    TRIGGERS.find((t) => t.key === effTrig) ?? TRIGGERS[0]

  const previewRows = [
    {
      icon: Zap,
      label: "Behavior",
      value: "Active — runs when its trigger fires",
    },
    {
      icon: effTrigRow.icon,
      label: "Trigger",
      value:
        effTrigRow.label +
        (effDetail ? ` — ${effDetail}` : " — only when you start it"),
    },
    {
      icon: FolderOpen,
      label: "Context",
      value: effContext || "—",
    },
    {
      icon: FolderSearch,
      label: "Can write",
      value: (llmSpec?.write_zone ?? []).join(", ") || "—",
    },
    {
      icon: Webhook,
      label: "Hooks",
      value:
        HOOKS.filter((h) => effHooks.includes(h.key))
          .map((h) => h.label)
          .join(", ") || "None",
    },
    {
      icon: Cpu,
      label: "Model",
      value: model || defaultModel || "Default (chat model)",
    },
    {
      icon: Hand,
      label: "Autonomy",
      value: "Writes inside its zone; other changes need approval",
    },
    {
      icon: Smile,
      label: "Personality",
      value: llmSpec?.personality || personality || "—",
    },
    {
      icon: Clock,
      label: "Cooldown",
      value: effCooldown ? `${effCooldown}s between fires` : "—",
    },
  ]

  /* what the agent receives each fire: the model's brief — it strips
   * the cadence into the trigger and folds replies into one clear
   * task, so it wins on any turn. Without it, the description plus
   * the replies verbatim. */
  const fullInstructions = useMemo(() => {
    const replies = thread
      .filter((t) => t.role === "user")
      .map((t) => t.text.trim())
      .filter(Boolean)
    const refined = compiledLLM?.instructions?.trim()
    if (refined) return refined
    return (
      instructions.trim() + (replies.length ? ` — ${replies.join("; ")}` : "")
    )
  }, [instructions, thread, compiledLLM])

  const spec = () => {
    const orig = agents.find((a) => a.id === editing)
    return {
      name: trimmed,
      instructions: instructions.trim(),
      personality: personality.trim(),
      trigger: trig,
      triggerDetail: detail.trim(),
      context: context.trim(),
      model,
      hooks,
      mode: "full" as const,
      freshChat,
      avatarSeed,
      /* the form only edits the cooldown for a watch — saving a
       * schedule agent must not silently zero the one it had */
      cooldown_s:
        trig === "watch" || compiledRaw
          ? Math.max(0, Math.floor(Number(cooldown)) || 0)
          : (orig?.cooldown_s ?? 0),
      /* a compile-applied spec wins over the original's — its raw
       * trigger detail and hooks are what the rail now shows */
      triggerRaw: compiledRaw?.triggerRaw ?? orig?.triggerRaw,
      hooksRaw: compiledRaw?.hooksRaw ?? orig?.hooksRaw,
    }
  }

  const reset = () => {
    setCreating(false)
    setEditing(null)
    setName("")
    setInstructions("")
    setPersonality("")
    setTrig("manual")
    setDetail("")
    setContext("")
    setModel("")
    setFreshChat(false)
    setAvatarSeed("")
    setHooks([])
    setCooldown("60")
    setStep("describe")
    setFormError(null)
    setBusy(false)
    setThread([])
    setChanged([])
    setDraft("")
    setCompiledLLM(null)
    setCompiling(false)
    setCompileNote(null)
    setCompiledRaw(null)
  }

  const compiledSpec = () => {
    const hooks = [...compiled.hooks]
    /* a watch with no path can't fire — degrade to manual and let a
       file_created hook over the context dirs carry the intent */
    if (compiled.trigger === "watch" && !watchable && compiled.context)
      hooks.push("file_created")
    return {
      name: trimmed,
      instructions: fullInstructions,
      personality: personality.trim(),
      trigger: (watchable ? "watch" : compiled.trigger ?? "manual") as AgentTrigger,
      triggerDetail: compiled.trigger ? compiled.detail : "",
      context: compiled.context,
      model,
      hooks,
      mode: "full" as const,
      cooldown_s: watchable ? 60 : 0,
      freshChat,
      avatarSeed,
    }
  }

  /* a compile is only valid for the text + model that produced it —
   * editing either drops the proposal and the chat */
  const stale = () => {
    setCompiledLLM(null)
    setCompileNote(null)
    setThread([])
    setDraft("")
    setChanged([])
    /* compiledRaw stays — it backs the rail fields the last compile
     * wrote, and those fields still show those values */
  }

  /* the local compile, shaped like a model proposal — review, the
   * trigger switcher and Create all work off ONE state either way */
  const fallbackResult = (): RoutineCompileResult => {
    const s = toSpec(compiledSpec())
    return {
      spec: {
        trigger_kind: s.trigger_kind ?? "manual",
        trigger_detail: s.trigger_detail ?? {},
        hooks: s.hooks ?? [],
        context: s.context ?? [],
        mode: "full",
        cooldown_s: s.cooldown_s ?? 0,
        description: "",
      },
      questions: [],
      resolved: [],
      message: "",
      instructions: "",
    }
  }

  /* review-step edits to the proposal: switch how it runs, set the
   * schedule, point it at a folder */
  const editSpec = (
    patch: Partial<RoutineCompileResult["spec"]>
  ) =>
    setCompiledLLM((c) =>
      c ? { ...c, spec: { ...c.spec, ...patch } } : c
    )
  const pickTrigger = (k: AgentTrigger) => {
    if (!compiledLLM) return
    const cur = compiledLLM.spec
    editSpec({
      trigger_kind: k,
      trigger_detail:
        k === "schedule"
          ? cur.trigger_kind === "schedule" &&
            typeof cur.trigger_detail.kind === "string"
            ? cur.trigger_detail
            : scheduleDetailFromText("every hour")
          : k === "watch"
            ? cur.trigger_kind === "watch"
              ? cur.trigger_detail
              : { path: "" }
            : {},
      cooldown_s: k === "watch" ? Math.max(cur.cooldown_s, 60) : cur.cooldown_s,
    })
    if (k === "schedule") setSchedText("")
  }

  /* The model is "happy" once a pass comes back with no questions
   * while the chat is open — only then can the user move on. */
  const ready =
    chatting &&
    !compiling &&
    compiledLLM !== null &&
    compiledLLM.questions.length === 0

  /* One compile pass. No `reply` = the description alone (or a retry
   * of the last reply). With a reply it is appended to the chat and the
   * whole transcript goes back so the model can judge it: unsatisfied →
   * it says what was vague and re-asks, as many rounds as it takes;
   * satisfied → "Continue to review" unlocks. */
  const compile = async (reply?: string) => {
    if (!trimmed || !instructions.trim() || compiling) return
    const base = thread.filter((t) => !t.error)
    /* in edit the task text is the first message — same shape as
     * create, where the description opens the conversation */
    const seed: ChatTurn[] =
      editing && base.length === 0
        ? [{ role: "user", text: instructions.trim() }]
        : base
    const next: ChatTurn[] = reply
      ? [...seed, { role: "user", text: reply }]
      : seed
    setThread(next)
    if (reply) setDraft("")
    setCompiling(true)
    setFormError(null)
    try {
      /* the agent's own model does the compile — "" means the chat
       * model the user actually talks to, never the server's daemon
       * default */
      const result = await api.compileRoutine({
        instructions: instructions.trim(),
        model: model || defaultModel || "",
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
        transcript: next.map((t) => ({
          role: t.role,
          text: t.text,
          questions: t.questions,
        })),
        /* what was decided so far — the model edits it. In edit mode
         * that's the agent's CURRENT settings (the rail), so a reply
         * like "every 5 seconds" rewrites the trigger without losing
         * the context and hooks it already had */
        current: editing
          ? toSpec(spec())
          : next.length > 0 && compiledLLM
            ? {
                ...compiledLLM.spec,
                instructions: compiledLLM.instructions || undefined,
              }
            : undefined,
      })
      setCompileNote(null)
      if (compiledLLM && next.length > 0) {
        const before = specSummary(compiledLLM.spec)
        const after = specSummary(result.spec)
        const diff = Object.keys(after).filter((k) => before[k] !== after[k])
        if (
          result.instructions &&
          result.instructions !== compiledLLM.instructions
        )
          diff.unshift("Task")
        setChanged(diff)
      }
      setCompiledLLM(result)
      /* in edit the rail is the settings surface — each pass rewrites
       * the fields the agent already had, the brief refills the task */
      if (editing) {
        applySpecToEdit(result.spec)
        if (result.instructions?.trim())
          setInstructions(result.instructions.trim())
      }
      if (result.questions.length > 0) {
        setThread([
          ...next,
          {
            role: "assistant",
            text: result.message || "A couple of quick questions first.",
            questions: result.questions,
          },
        ])
        return
      }
      /* no questions — the model confirms in the chat and the user
       * advances; jumping straight to review hid the conversation */
      setThread([
        ...next,
        {
          role: "assistant",
          text: result.message || "That covers it — ready to review.",
        },
      ])
    } catch (e) {
      const msg = e instanceof Error ? e.message : "error"
      if (next.length > 0) {
        /* mid-chat the user's answers are in play — keep them and
         * offer a retry instead of silently swapping the spec */
        setThread([
          ...next,
          {
            role: "assistant",
            text: `I couldn't process that (${msg}).`,
            error: true,
          },
        ])
        return
      }
      /* no model reachable at all — fall back to the local compile so
       * the flow still works; the note rides into review (or the rail
       * in edit — the same guesses land in the fields) */
      const fb = fallbackResult()
      setCompiledLLM(fb)
      setCompileNote(
        `LLM compile unavailable — ${msg} — showing compiled settings instead`
      )
      if (editing) applySpecToEdit(fb.spec)
      else setStep("review")
    } finally {
      setCompiling(false)
    }
  }

  /* keep the newest bubble in view */
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" })
  }, [thread, compiling])

  const create = async () => {
    if (!trimmed || busy) return
    setBusy(true)
    setFormError(null)
    try {
      if (editing) await update(editing, spec())
      else if (compiledLLM)
        /* the proposal (the model's, or the local fallback — same
         * shape) posts as reviewed; the server re-validates every
         * field on create */
        await addSpec({
          name: trimmed,
          instructions: fullInstructions,
          model,
          enabled: true,
          fresh_chat: freshChat,
          ...compiledLLM.spec,
          /* a personality the user typed wins over the model's guess —
           * an empty field falls back to whatever the compile set */
          personality: personality.trim()
            || compiledLLM.spec.personality
            || "",
          /* after the spread — a dice-rolled seed wins over anything
           * the compile carried */
          avatar_seed: avatarSeed || undefined,
          /* the agent's chat is the conversation it was created on —
           * the description opens it, the clarify thread continues it,
           * runs land in the same place */
          chat_seed: thread.length
            ? [
                { role: "user" as const, text: instructions.trim() },
                ...thread
                  .filter((t) => !t.error)
                  .map((t) => ({
                    role: t.role,
                    text: t.text,
                    questions: t.questions,
                  })),
              ]
            : undefined,
        })
      else await add(compiledSpec())
      reset()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Save failed")
    } finally {
      setBusy(false)
    }
  }

  const runAgent = async (id: string) => {
    setRunning(true)
    setRunError(null)
    try {
      await fireRun(id)
      setRunRows(await fetchRuns(id))
    } catch (e) {
      /* "paused", "cap reached", "still running" — say so */
      setRunError(e instanceof Error ? e.message : "Couldn't start a run")
    } finally {
      setRunning(false)
    }
  }

  const deleteAgent = async () => {
    if (!sel) return
    if (!confirmDel) {
      setConfirmDelFor(sel.id)
      return
    }
    setBusy(true)
    setRunError(null)
    try {
      await removeAgent(sel.id)
      /* the agent is gone — an edit/create surface for it would save
       * into a 404 */
      setEditing(null)
      setCreating(false)
      setStep("describe")
    } catch (e) {
      setRunError(e instanceof Error ? e.message : "Couldn't delete it")
    } finally {
      setBusy(false)
      setConfirmDelFor(null)
    }
  }

  const decide = async (a: RoutineApproval, approved: boolean) => {
    try {
      await api.resolveRoutineApproval(a.id, approved)
    } catch (e) {
      setRunError(e instanceof Error ? e.message : "Couldn't save that")
    }
    if (selected) {
      const [r, d] = await Promise.all([fetchRuns(selected), api.routine(selected)])
      setRunRows(r)
      setPending(d.pending_approvals)
    }
  }

  /* "Edit" lifts the agent's spec back into the same form — the
   * create path and the edit path stay one surface */
  const edit = () => {
    if (!sel) return
    setName(sel.name)
    setInstructions(sel.instructions)
    setPersonality(sel.personality)
    setTrig(sel.trigger)
    setDetail(sel.triggerDetail)
    setContext(sel.context)
    setModel(sel.model)
    setFreshChat(!!sel.freshChat)
    setAvatarSeed(sel.avatarSeed)
    setHooks(sel.hooks ?? [])
    setCooldown(String(sel.cooldown_s || 60))
    /* a leftover create chat must not bleed into this agent's edit */
    stale()
    setCompiledRaw(null)
    setEditing(sel.id)
    setCreating(true)
  }

  /* a compile pass (model or fallback) applied to the edit rail —
   * the fields show exactly what Save will write, and the raw
   * structured parts ride along untouched */
  const applySpecToEdit = (s: {
    trigger_kind?: string
    trigger_detail?: Record<string, unknown>
    hooks?: { kind: string }[]
    context?: string[]
    cooldown_s?: number
    personality?: string
  }) => {
    const t =
      s.trigger_kind === "schedule" || s.trigger_kind === "watch" ||
      s.trigger_kind === "mention"
        ? (s.trigger_kind as AgentTrigger)
        : "manual"
    const d = s.trigger_detail ?? {}
    setTrig(t)
    setDetail(triggerText(t, d))
    setContext((s.context ?? []).join(", "))
    setHooks((s.hooks ?? []).map((h) => h.kind))
    setCooldown(String(s.cooldown_s ?? 60))
    /* the compile always carries the key — an empty model value must
     * not wipe a personality the user typed */
    if (s.personality) setPersonality(s.personality)
    setCompiledRaw({
      triggerRaw: d,
      hooksRaw: s.hooks ?? [],
      cooldown_s: s.cooldown_s ?? 0,
    })
  }

  const startCreate = () => {
    setName(NAME_POOL[Math.floor(Math.random() * NAME_POOL.length)])
    setAvatarSeed("")
    setStep("describe")
    setCreating(true)
  }

  /* externally-driven opens (command palette "New AI Agent") arm the
   * create form once per open — autoCreate stays set until close */
  useEffect(() => {
    if (open && autoCreate) startCreate()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, autoCreate])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent className="flex h-[90vh] w-[80vw] max-w-[80vw] flex-col gap-0 overflow-hidden p-0 sm:max-w-[80vw]">
        <DialogHeader className="border-b border-border px-6 py-4">
          <DialogTitle className="flex items-center gap-2 text-base">
            <BLogoIcon className="h-4 w-4" />
            Agents
          </DialogTitle>
          <DialogDescription>
            Scheduled and event-driven routines that run the agent for you.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          defaultValue="agents"
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="border-b border-border px-3 py-1.5">
            <TabsList>
              <TabsTrigger value="agents">Agents</TabsTrigger>
              <TabsTrigger value="settings">Settings</TabsTrigger>
            </TabsList>
          </div>

          <TabsContent
            value="agents"
            className="m-0 flex min-h-0 flex-1 data-[state=inactive]:hidden"
          >
            <ResizablePanelGroup
              orientation="horizontal"
              className="min-h-0 flex-1"
            >
              {/* left — the roster */}
              <ResizablePanel
                defaultSize={320}
                minSize={200}
                maxSize="45%"
                className="flex flex-col"
              >
                <ScrollArea className="flex-1">
                  <div className="space-y-0.5 p-2">
                    {agents.length === 0 && !creating && (
                      <div className="px-2 py-6 text-center text-micro text-muted-foreground">
                        No agents yet.
                      </div>
                    )}
                    {agents.map((a) => (
                      <button
                        key={a.id}
                        onClick={() => {
                          select(a.id)
                          setCreating(false)
                        }}
                        className={cn(
                          "flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors",
                          selected === a.id && !creating
                            ? "bg-accent"
                            : "hover:bg-accent/60"
                        )}
                      >
                        <span className="mt-0.5 shrink-0 overflow-hidden rounded-full ring-1 ring-border/60">
                          <AgentAvatar
                            name={a.avatarSeed || a.name}
                            size={36}
                          />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 text-sm font-semibold leading-tight">
                            <span className="truncate">{a.name}</span>
                            {a.builtin && (
                              <BadgeCheck
                                className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                aria-label="Built-in agent"
                              />
                            )}
                          </span>
                          <span className="mt-1 line-clamp-2 block text-micro leading-snug text-muted-foreground">
                            {a.description}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                </ScrollArea>

                <div className="border-t border-border p-3">
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full"
                    onClick={startCreate}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Create agent
                  </Button>
                </div>
              </ResizablePanel>
              <ResizableHandle withHandle />

              {/* right — create form / selected spec / skeleton */}
              <ResizablePanel minSize="30%">
                {creating ? (
                  <ScrollArea className="h-full">
                    <div className="space-y-8 px-10 py-8">
                      {/* main column — identity + task */}
                      <div className="space-y-8">
                        <div>
                          <div className="flex items-center gap-3">
                            <div className="text-sm font-semibold">
                              {editing
                                ? "Edit agent"
                                : step === "review"
                                  ? "Review settings"
                                  : "New agent"}
                            </div>
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {editing || step === "describe"
                              ? "Give it a name and a job — you can refine everything later."
                              : "Check the settings compiled from your description — approve to create the agent."}
                          </p>
                        </div>
                        {(editing || step === "describe") && (
                        <div className="flex items-center gap-4">
                          <span className="relative shrink-0">
                            <span className="block overflow-hidden rounded-full ring-1 ring-border/60">
                              <AgentAvatar
                                name={
                                  avatarSeed ||
                                  (editing
                                    ? sel?.avatarSeed || sel?.name || "agent"
                                    : trimmed || "new agent")
                                }
                                size={56}
                              />
                            </span>
                            <button
                              type="button"
                              title="Shuffle avatar"
                              aria-label="Shuffle avatar"
                              onClick={() =>
                                setAvatarSeed(
                                  `${trimmed || sel?.name || "agent"}~${Math.random().toString(36).slice(2, 8)}`
                                )
                              }
                              className="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
                            >
                              <Dices className="h-3 w-3" />
                            </button>
                          </span>
                          <div className="flex-1">
                            <Input
                              autoFocus
                              value={name}
                              onChange={(e) => setName(e.target.value)}
                              placeholder="Name your agent"
                              className="h-9 rounded-lg text-xs"
                            />
                            <p className="mt-1.5 text-micro text-muted-foreground">
                              Something friendly — it'll show up in chat and run
                              history.
                            </p>
                          </div>
                        </div>

                        )}
                        {(editing || step === "describe") && (
                        <div className="space-y-2.5">
                          <div>
                            <label className="text-xs font-medium">
                              What should it do?
                            </label>
                            <p className="mt-0.5 text-micro text-muted-foreground">
                              Plain language is fine — be as specific as you
                              like.
                            </p>
                          </div>
                          <Textarea
                            aria-label="What should it do"
                            value={instructions}
                            onChange={(e) => {
                              setInstructions(e.target.value)
                              if (compiledLLM || chatting) stale()
                            }}
                            placeholder='e.g. "Run any new samples that appear in this folder", "Every two hours cross-check my work against the rules in this notebook"'
                            className="min-h-32 rounded-lg text-xs leading-relaxed"
                          />
                          {/* advanced — behavior shaping most agents never
                              need: personality voice and per-run chat
                              isolation live behind a fold so the form's
                              main path stays name + task */}
                          <Collapsible>
                            <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-md py-1 text-micro font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground">
                              <ChevronRight className="h-3 w-3 group-data-[state=open]:hidden" />
                              <ChevronDown className="hidden h-3 w-3 group-data-[state=open]:block" />
                              Advanced
                            </CollapsibleTrigger>
                            <CollapsibleContent>
                              <div className="space-y-3 pt-2">
                                <div>
                                  <label className="text-xs font-medium">
                                    Personality{" "}
                                    <span className="font-normal text-muted-foreground">
                                      (optional)
                                    </span>
                                  </label>
                                  <p className="mt-0.5 text-micro text-muted-foreground">
                                    How it should come across in its replies —
                                    tone, style, role. The task itself stays
                                    the same.
                                  </p>
                                  <Textarea
                                    aria-label="Personality"
                                    value={personality}
                                    onChange={(e) =>
                                      setPersonality(e.target.value)
                                    }
                                    placeholder='e.g. "Cheerful and casual, answers with cat puns", "Terse formal reports only"'
                                    className="mt-1.5 min-h-16 rounded-lg text-xs leading-relaxed"
                                  />
                                </div>
                                <div className="flex items-center gap-3">
                                  <Switch
                                    aria-label="New chat per run"
                                    checked={freshChat}
                                    onCheckedChange={setFreshChat}
                                  />
                                  <div className="min-w-0">
                                    <div className="text-xs font-medium">
                                      New chat per run
                                    </div>
                                    <div className="text-micro leading-tight text-muted-foreground">
                                      each fire opens its own chat instead of
                                      appending to this agent's one tab
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </CollapsibleContent>
                          </Collapsible>
                          <div className="flex items-center gap-3 pt-1">
                            <label className="flex items-center gap-1.5 text-micro font-medium uppercase tracking-wide text-muted-foreground">
                              <Cpu className="h-3 w-3" />
                              Model
                            </label>
                            <Select
                              value={model || "__default"}
                              onValueChange={(v) => {
                                setModel(v === "__default" ? "" : v)
                                if (compiledLLM || chatting) stale()
                              }}
                              onOpenChange={(o) => {
                                if (o)
                                  void useChat.getState().refreshModels()
                              }}
                            >
                              <SelectTrigger className="h-8 w-64 rounded-lg text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__default">
                                  Default (chat model)
                                </SelectItem>
                                {usableModels.map((m) => (
                                  <SelectItem key={m.name} value={m.name}>
                                    {m.name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <span className="text-micro text-muted-foreground">
                              runs the agent and compiles this
                            </span>
                          </div>
                          {editing && (
                            <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5">
                              <span className="text-micro font-medium uppercase tracking-wide text-muted-foreground">
                                Current settings
                              </span>
                              {[
                                [
                                  "Trigger",
                                  (TRIGGERS.find((t) => t.key === trig)
                                    ?.label ?? "Manual") +
                                    (detail.trim()
                                      ? ` — ${detail.trim()}`
                                      : trig === "manual"
                                        ? " — only when you start it"
                                        : ""),
                                ],
                                ["Context", context.trim() || "—"],
                                [
                                  "Hooks",
                                  hooks.length
                                    ? hooks
                                        .map(
                                          (h) =>
                                            HOOKS.find((x) => x.key === h)
                                              ?.label ?? h
                                        )
                                        .join(", ")
                                    : "None",
                                ],
                                [
                                  "Cooldown",
                                  cooldown ? `${cooldown}s between fires` : "—",
                                ],
                              ].map(([k, v]) => (
                                <div
                                  key={k}
                                  className="flex items-baseline gap-2 text-micro"
                                >
                                  <span className="w-14 shrink-0 text-muted-foreground">
                                    {k}
                                  </span>
                                  <span className="min-w-0 truncate">{v}</span>
                                </div>
                              ))}
                            </div>
                          )}
                          {editing && (
                            <p className="text-micro text-muted-foreground">
                              Edit the task, then Recompile settings below
                            </p>
                          )}

                        </div>
                        )}

                        {/* step 2 — the approval surface: every setting the
                            server will persist, shown before it exists */}
                        {!editing && step === "review" && (
                          <div className="space-y-4 rounded-2xl border border-border/50 bg-muted/30 p-5">
                            <div className="flex items-start gap-3">
                              <span className="shrink-0 overflow-hidden rounded-full ring-1 ring-border/60">
                                <AgentAvatar
                                  name={avatarSeed || trimmed || "new agent"}
                                  size={40}
                                />
                              </span>
                              <div className="min-w-0">
                                <div className="truncate text-sm font-semibold">
                                  {trimmed}
                                </div>
                                <p className="mt-1 line-clamp-3 text-micro leading-relaxed text-muted-foreground">
                                  {fullInstructions}
                                </p>
                              </div>
                            </div>
                            <Separator />
                            <div>
                              {previewRows.map((row, i) => (
                                <div key={row.label}>
                                  {i > 0 && <Separator />}
                                  <div className="flex items-center justify-between gap-4 py-2.5">
                                    <span className="flex items-center gap-2.5 text-xs">
                                      <row.icon className="h-3.5 w-3.5 text-muted-foreground" />
                                      {row.label}
                                    </span>
                                    <span className="max-w-72 truncate text-right text-micro text-muted-foreground">
                                      {row.value}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                            {(compiledLLM?.resolved?.length ?? 0) > 0 && (
                              <>
                                <Separator />
                                <div className="space-y-2 pt-1">
                                  <div className="flex items-center gap-1.5 text-micro font-medium uppercase tracking-wide text-emerald-600 dark:text-emerald-500">
                                    <BadgeCheck className="h-3.5 w-3.5" />
                                    Resolved from your workspace
                                  </div>
                                  {compiledLLM!.resolved.map((r) => (
                                    <div
                                      key={r.item}
                                      className="flex items-center justify-between gap-4 rounded-lg bg-emerald-500/5 px-3 py-2"
                                    >
                                      <span className="text-xs capitalize">
                                        {r.item}
                                      </span>
                                      <span className="truncate text-right font-mono text-micro text-muted-foreground">
                                        {r.value}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </>
                            )}
                            {/* the model path refines through the chat
                                below — this manual switcher is the
                                fallback's only way to fix a heuristic
                                spec (no model to talk to) */}
                            {llmSpec && !compileNote && (
                              <>
                                <Separator />
                                <p className="pt-1 text-micro text-muted-foreground">
                                  Want a different trigger, cadence or folder?
                                  Just say so in the chat below — it rewrites
                                  the settings.
                                </p>
                              </>
                            )}
                            {llmSpec && compileNote && (
                              <>
                                <Separator />
                                <div className="space-y-3 pt-1">
                                  <div>
                                    <div className="text-xs font-medium">
                                      How should it run?
                                    </div>
                                    <p className="mt-0.5 text-micro text-muted-foreground">
                                      Agents are meant to run on their own in
                                      the background. Choose Manual only if
                                      you&rsquo;ll start it yourself.
                                    </p>
                                  </div>
                                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                                    {TRIGGERS.map((t) => (
                                      <button
                                        key={t.key}
                                        type="button"
                                        aria-pressed={effTrig === t.key}
                                        onClick={() => pickTrigger(t.key)}
                                        className={cn(
                                          "flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left text-xs transition-colors",
                                          effTrig === t.key
                                            ? "border-primary/50 bg-background shadow-sm"
                                            : "border-transparent bg-background/60 text-muted-foreground hover:bg-background hover:text-foreground"
                                        )}
                                      >
                                        <t.icon className="h-3.5 w-3.5" />
                                        {t.label}
                                      </button>
                                    ))}
                                  </div>
                                  {effTrig === "schedule" && (
                                    <div className="space-y-2">
                                      <Input
                                        value={schedText}
                                        onChange={(e) => {
                                          setSchedText(e.target.value)
                                          if (e.target.value.trim())
                                            editSpec({
                                              trigger_detail:
                                                scheduleDetailFromText(
                                                  e.target.value
                                                ),
                                            })
                                        }}
                                        placeholder="e.g. every 2 hours · weekdays 9:00 · mondays at 7:45"
                                        aria-label="Schedule"
                                        className="h-9 rounded-lg bg-background text-xs"
                                      />
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        {SCHEDULE_CHIPS.map((c) => (
                                          <button
                                            key={c}
                                            type="button"
                                            onClick={() => {
                                              setSchedText(c)
                                              editSpec({
                                                trigger_detail:
                                                  scheduleDetailFromText(c),
                                              })
                                            }}
                                            className="rounded-full bg-muted/70 px-2.5 py-1 text-micro text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                          >
                                            {c}
                                          </button>
                                        ))}
                                      </div>
                                      <p className="text-micro text-muted-foreground">
                                        Runs{" "}
                                        <span className="font-medium text-foreground">
                                          {effDetail || "—"}
                                        </span>
                                      </p>
                                    </div>
                                  )}
                                  {effTrig === "watch" && (
                                    <div>
                                      <label className="text-xs font-medium">
                                        Folder to watch
                                      </label>
                                      <Input
                                        value={String(
                                          llmSpec.trigger_detail.path ?? ""
                                        )}
                                        onChange={(e) =>
                                          editSpec({
                                            trigger_detail: {
                                              ...llmSpec.trigger_detail,
                                              path: e.target.value,
                                            },
                                          })
                                        }
                                        placeholder="e.g. data/sequencer-out"
                                        className="mt-1.5 h-9 rounded-lg bg-background text-xs"
                                      />
                                      <p className="mt-1 text-micro text-muted-foreground">
                                        {llmSpec.trigger_detail.path
                                          ? "Runs whenever a new file lands here."
                                          : "The agent needs a folder to watch."}
                                      </p>
                                    </div>
                                  )}
                                </div>
                              </>
                            )}
                            <Separator />
                            <p className="text-micro text-muted-foreground">
                              {effTrig === "manual"
                                ? "It only runs when you press Run now — writes inside its zone run unattended, and other changes wait for your approval. You can refine every setting after creating."
                                : "It runs on its own in the background once created — and acts without asking. You can refine every setting after creating."}
                            </p>
                          </div>
                        )}

                        {/* the clarification chat — the textarea above is
                            the first message; the model answers it here.
                            The aside previews what it decided — the only
                            settings surface in edit mode too */}
                        {chatting && (
                          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
                          <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                            <div className="flex items-center justify-between border-b border-border/60 px-4 py-2.5">
                              <span className="flex items-center gap-2 text-xs font-medium">
                                <Sparkles className="h-3.5 w-3.5 text-primary" />
                                Clarifying with{" "}
                                {model || defaultModel || "the chat model"}
                              </span>
                            </div>
                            <div
                              role="log"
                              aria-live="polite"
                              className="max-h-80 space-y-3 overflow-y-auto px-4 py-4"
                            >
                              {thread.map((t, i) =>
                                t.role === "user" ? (
                                  <div key={i} className="flex justify-end">
                                    <div className="max-w-[80%] rounded-2xl rounded-tr-sm bg-primary px-3.5 py-2 text-xs leading-relaxed text-primary-foreground">
                                      {t.text}
                                    </div>
                                  </div>
                                ) : (
                                  <div key={i} className="flex items-start gap-2.5">
                                    <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                                      <Sparkles className="h-3 w-3" />
                                    </span>
                                    <div
                                      className={cn(
                                        "max-w-[85%] space-y-2 rounded-2xl rounded-tl-sm px-3.5 py-2.5 text-xs leading-relaxed",
                                        t.error
                                          ? "bg-destructive/10 text-destructive"
                                          : "bg-muted"
                                      )}
                                    >
                                      <p>{t.text}</p>
                                      {t.error && (
                                        <button
                                          type="button"
                                          disabled={compiling}
                                          onClick={() => void compile()}
                                          className="font-medium underline underline-offset-2 disabled:opacity-50"
                                        >
                                          Try again
                                        </button>
                                      )}
                                      {t.questions && t.questions.length > 0 && (
                                        <ol className="space-y-1.5">
                                          {t.questions.map((q, qi) => (
                                            <li key={q.id} className="flex gap-2">
                                              <span className="text-muted-foreground">
                                                {qi + 1}.
                                              </span>
                                              <span>
                                                <span className="font-medium">
                                                  {q.question}
                                                </span>
                                                {q.required && (
                                                  <Badge
                                                    variant="outline"
                                                    className="ml-1.5 px-1.5 py-0 text-micro font-normal"
                                                  >
                                                    needed
                                                  </Badge>
                                                )}
                                                {q.placeholder && (
                                                  <span className="mt-0.5 block text-micro text-muted-foreground">
                                                    e.g. {q.placeholder}
                                                  </span>
                                                )}
                                              </span>
                                            </li>
                                          ))}
                                        </ol>
                                      )}
                                    </div>
                                  </div>
                                )
                              )}
                              {compiling && (
                                <div
                                  className="flex items-start gap-2.5"
                                  aria-label="thinking"
                                >
                                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                                    <Sparkles className="h-3 w-3" />
                                  </span>
                                  <div className="flex items-center gap-1 rounded-2xl rounded-tl-sm bg-muted px-3.5 py-3">
                                    {[0, 150, 300].map((d) => (
                                      <span
                                        key={d}
                                        className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground/60"
                                        style={{ animationDelay: `${d}ms` }}
                                      />
                                    ))}
                                  </div>
                                </div>
                              )}
                              <div ref={endRef} />
                            </div>
                            {ready && (
                              <div className="flex items-center justify-between gap-3 border-t border-emerald-500/20 bg-emerald-500/5 px-4 py-2.5">
                                <span className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-500">
                                  <BadgeCheck className="h-3.5 w-3.5" />
                                  All set — that&rsquo;s everything it needs.
                                </span>
                                {!editing && step === "describe" && (
                                  <Button
                                    size="sm"
                                    className="h-8 rounded-lg text-xs"
                                    onClick={() => setStep("review")}
                                  >
                                    Continue to review
                                    <ArrowRight className="ml-1 h-3.5 w-3.5" />
                                  </Button>
                                )}
                              </div>
                            )}
                            <form
                              className="flex items-center gap-2 border-t border-border/60 p-3"
                              onSubmit={(e) => {
                                e.preventDefault()
                                const v = draft.trim()
                                if (v && !compiling) void compile(v)
                              }}
                            >
                              <Input
                                value={draft}
                                onChange={(e) => setDraft(e.target.value)}
                                disabled={compiling}
                                placeholder={ready ? "Add or change something…" : "Reply…"}
                                aria-label="Reply to the model"
                                className="h-9 rounded-lg bg-background text-xs"
                              />
                              <Button
                                type="submit"
                                size="sm"
                                className="h-9 rounded-lg"
                                disabled={compiling || !draft.trim()}
                                aria-label="Send reply"
                              >
                                <Send className="h-3.5 w-3.5" />
                              </Button>
                            </form>
                          </div>
                          <aside
                            aria-label="Live settings"
                            className="h-fit rounded-xl border border-border bg-card p-4 shadow-sm"
                          >
                            <div className="flex items-center gap-2 text-xs font-medium">
                              <Wand2 className="h-3.5 w-3.5 text-primary" />
                              Live settings
                            </div>
                            <p className="mt-0.5 text-micro text-muted-foreground">
                              Updates as you answer.
                            </p>
                            <div className="mt-2">
                              {[
                                {
                                  icon: Pencil,
                                  label: "Task",
                                  value: fullInstructions,
                                },
                                ...previewRows.filter(
                                  (r) =>
                                    r.label !== "Behavior" &&
                                    r.label !== "Model"
                                ),
                              ].map((row, i) => {
                                const hit = changed.includes(row.label)
                                return (
                                  <div key={`${row.label}:${row.value}`}>
                                    {i > 0 && <Separator />}
                                    <div
                                      className={cn(
                                        "-mx-2 rounded-md px-2 py-2.5 transition-colors",
                                        hit &&
                                          "animate-in fade-in bg-emerald-500/10 duration-500"
                                      )}
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="flex items-center gap-2 text-xs">
                                          <row.icon className="h-3.5 w-3.5 text-muted-foreground" />
                                          {row.label}
                                        </span>
                                        {hit && (
                                          <span className="text-micro font-medium text-emerald-600 dark:text-emerald-500">
                                            updated
                                          </span>
                                        )}
                                      </div>
                                      <p className="mt-1 line-clamp-4 break-words text-micro leading-relaxed text-muted-foreground">
                                        {row.value || "—"}
                                      </p>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          </aside>
                          </div>
                        )}
                      </div>

                      {/* settings live in the chat + the Live settings
                          preview — no pickers; edit ends with Save,
                          create steps through describe/review */}
                      {compileNote && (editing || step === "review") && (
                        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-600 dark:text-amber-500">
                          {compileNote}
                        </div>
                      )}
                      {formError && (
                        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
                          {formError}
                        </div>
                      )}
                      {/* edit and create share the describe screen —
                          the compile button + banner are the entry
                          point, the chat does the rest */}
                      {editing || step === "describe" ? (
                        <div className="space-y-3">
                          {compiling && !chatting && (
                            <div className="flex items-start gap-3 rounded-xl border border-primary/25 bg-primary/5 px-4 py-3.5">
                              <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-primary" />
                              <div className="min-w-0">
                                <div className="text-xs font-medium">
                                  Compiling with{" "}
                                  {model || defaultModel || "chat model"}
                                  …
                                </div>
                                <div className="mt-0.5 text-micro leading-relaxed text-muted-foreground">
                                  Reading your description and workspace
                                  folders — resolving folders, picking a
                                  trigger, and checking for blanks.
                                </div>
                              </div>
                            </div>
                          )}
                          <div className="flex gap-2">
                            {/* once the chat is open, replying IS the
                                action — no second button to confuse */}
                            {!chatting && (
                              <Button
                                className="h-9 rounded-lg text-xs"
                                disabled={
                                  !trimmed || !instructions.trim() || compiling
                                }
                                onClick={() => void compile()}
                              >
                                {compiling ? (
                                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Wand2 className="mr-1.5 h-3.5 w-3.5" />
                                )}
                                {editing ? "Recompile settings" : "Compile settings"}
                                {!compiling && (
                                  <ArrowRight className="ml-1 h-3.5 w-3.5" />
                                )}
                              </Button>
                            )}
                            {editing && (
                              <Button
                                className="h-9 rounded-lg text-xs"
                                disabled={!trimmed || busy || compiling}
                                onClick={() => void create()}
                              >
                                {busy && (
                                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                                )}
                                Save changes
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              className="h-9 rounded-lg text-xs"
                              disabled={busy || compiling}
                              onClick={reset}
                            >
                              Cancel
                            </Button>
                          </div>
                        </div>
                      ) : (
                          <div className="flex gap-2">
                            <Button
                              className="h-9 rounded-lg text-xs"
                              disabled={!trimmed || busy}
                              onClick={() => void create()}
                            >
                              {busy && (
                                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                              )}
                              Create agent
                            </Button>
                            <Button
                              variant="ghost"
                              className="h-9 rounded-lg text-xs"
                              disabled={busy}
                              onClick={() => setStep("describe")}
                            >
                              <ArrowLeft className="mr-1 h-3.5 w-3.5" />
                              Back
                            </Button>
                            <Button
                              variant="ghost"
                              className="h-9 rounded-lg text-xs"
                              disabled={busy}
                              onClick={reset}
                            >
                              Cancel
                            </Button>
                          </div>
                        )}
                    </div>
                  </ScrollArea>
                ) : (
                  <div className="mx-auto w-4/5 space-y-5 p-8">
                    {sel && (
                      <>
                        {/* hero — avatar + identity + actions, page-style
                            rather than carded */}
                        <div className="flex items-start gap-5 px-1">
                          <span className="shrink-0 overflow-hidden rounded-2xl ring-1 ring-border/60">
                            <AgentAvatar
                              name={sel.avatarSeed || sel.name}
                              size={84}
                            />
                          </span>
                          <div className="min-w-0 pt-1">
                            <div className="flex items-center gap-2.5">
                              <span className="truncate text-lg font-semibold tracking-tight">
                                {sel.name}
                              </span>
                              {sel.builtin && (
                                <Badge variant="secondary" className="gap-1">
                                  <BadgeCheck className="h-3 w-3" />
                                  Built-in
                                </Badge>
                              )}
                            </div>
                            <div className="mt-1 text-xs text-muted-foreground">
                              @{sel.name.toLowerCase()} · {sel.description}
                            </div>
                            <div className="mt-0.5 text-micro text-muted-foreground/80">
                              Your agent since{" "}
                              {new Date(sel.createdAt).toLocaleDateString(
                                undefined,
                                { month: "long", day: "numeric", year: "numeric" }
                              )}
                            </div>
                            <div className="mt-3 flex gap-2">
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={running}
                                onClick={() => void runAgent(sel.id)}
                                title="Fire a manual run now"
                              >
                                {running ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Play className="h-3.5 w-3.5" />
                                )}
                                Run now
                              </Button>
                              {sel.chatSessionId && (
                                /* every run appends its turn to the
                                 * agent's own chat tab — this opens it */
                                <DialogClose asChild>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() =>
                                      void useChat
                                        .getState()
                                        .openChat(sel.chatSessionId!)
                                    }
                                  >
                                    <MessageSquare className="h-3.5 w-3.5" />
                                    Chat
                                  </Button>
                                </DialogClose>
                              )}
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={edit}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                                Edit
                              </Button>
                              {/* built-in agents (e.g. Quill) are
                               * permanent — the backend refuses the
                               * delete too, so the button just isn't
                               * offered */}
                              {!sel.builtin &&
                                (confirmDel ? (
                                  /* deletes the agent AND everything it
                                   * owns — runs, approvals, chat tab,
                                   * watch state — so it asks twice */
                                  <span className="flex items-center gap-1.5">
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      disabled={busy}
                                      onClick={() => void deleteAgent()}
                                    >
                                      {busy ? (
                                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                      ) : (
                                        <Trash2 className="h-3.5 w-3.5" />
                                      )}
                                      Delete everything?
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-8 px-2 text-xs"
                                      onClick={() => setConfirmDelFor(null)}
                                    >
                                      Keep
                                    </Button>
                                  </span>
                                ) : (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="text-muted-foreground hover:text-destructive"
                                    onClick={() => void deleteAgent()}
                                    title="Delete this agent, its runs and its chat"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </Button>
                                ))}
                            </div>
                            {runError && (
                              <p
                                role="alert"
                                className="mt-2 text-micro text-destructive"
                              >
                                {runError}
                              </p>
                            )}
                          </div>
                          <div className="ml-auto mt-1 flex items-center gap-2">
                            <Badge variant="secondary">
                              {sel.enabled ? "Active" : "Paused"}
                            </Badge>
                            <Switch
                              checked={sel.enabled}
                              onCheckedChange={() => toggle(sel.id)}
                              aria-label="toggle agent"
                            />
                          </div>
                        </div>

                        {/* sub-tabs organize the spec — task prompt,
                            behavior toggles, and run history each get
                            their own surface */}
                        <Tabs defaultValue="task" className="w-full">
                          <TabsList>
                            <TabsTrigger value="task">Task</TabsTrigger>
                            <TabsTrigger value="behavior">Behavior</TabsTrigger>
                            <TabsTrigger value="runs">Runs</TabsTrigger>
                          </TabsList>

                          <TabsContent value="task" className="mt-4">
                            <div className="space-y-2.5 px-1">
                              <div className="text-sm font-semibold">Task</div>
                              {sel.instructions ? (
                                /* the task is authored markdown — Quill's
                                 * numbered analysis contract, headers,
                                 * inline code — render it structured, not
                                 * as one flat wall of text */
                                <Markdown
                                  text={sel.instructions}
                                  className="text-xs leading-relaxed text-muted-foreground"
                                />
                              ) : (
                                <p className="text-xs leading-relaxed text-muted-foreground">
                                  <span className="italic">
                                    No task set — edit the agent to give it
                                    instructions.
                                  </span>
                                </p>
                              )}
                              <p className="text-micro text-muted-foreground/70">
                                What the agent does each time it runs.
                              </p>
                              {sel.personality && (
                                <div className="mt-4 space-y-1.5">
                                  <div className="text-sm font-semibold">
                                    Personality
                                  </div>
                                  <p className="text-xs leading-relaxed text-muted-foreground">
                                    {sel.personality}
                                  </p>
                                </div>
                              )}
                            </div>
                          </TabsContent>

                          <TabsContent value="behavior" className="mt-4">
                            <div className="px-1">
                              <div className="text-sm font-semibold">
                                Behavior
                              </div>
                              <div className="mt-2">
                                {(
                                  [
                                    {
                                      icon: Zap,
                                      label: "Active",
                                      hint: "Runs when its trigger fires — paused agents never fire.",
                                      control: (
                                        <Switch
                                          checked={sel.enabled}
                                          onCheckedChange={() => toggle(sel.id)}
                                          aria-label="toggle agent"
                                        />
                                      ),
                                    },
                                    {
                                      icon:
                                        sel.trigger === "schedule"
                                          ? Clock
                                          : sel.trigger === "watch"
                                            ? FolderSearch
                                            : Play,
                                      label: "Trigger",
                                      hint:
                                        sel.trigger === "manual"
                                          ? "Only runs when you start it."
                                          : sel.trigger === "schedule"
                                            ? "Fires on the schedule you set."
                                            : "Fires when the watched folder changes.",
                                      control: (
                                        <Badge variant="outline">
                                          {sel.trigger === "manual"
                                            ? "Manual"
                                            : sel.trigger === "schedule"
                                              ? sel.triggerDetail || "scheduled"
                                              : sel.triggerDetail || "watching"}
                                        </Badge>
                                      ),
                                    },
                                    {
                                      icon: Cpu,
                                      label: "Model",
                                      hint: "The model it runs on.",
                                      control: (
                                        <Badge
                                          variant="outline"
                                          className="max-w-56 truncate"
                                        >
                                          {sel.model || "Default"}
                                        </Badge>
                                      ),
                                    },
                                    {
                                      icon: Webhook,
                                      label: "Hooks",
                                      hint: "Extra events it also reacts to.",
                                      control: sel.hooks?.length ? (
                                        <span className="flex max-w-56 flex-wrap justify-end gap-1">
                                          {sel.hooks.map((h) => (
                                            <Badge key={h} variant="outline">
                                              {HOOKS.find((x) => x.key === h)
                                                ?.label ?? h}
                                            </Badge>
                                          ))}
                                        </span>
                                      ) : (
                                        <span className="text-xs text-muted-foreground">
                                          None
                                        </span>
                                      ),
                                    },
                                    {
                                      icon: Hand,
                                      label: "Autonomy",
                                      hint:
                                        sel.mode === "full"
                                          ? "Runs on its own — no approvals."
                                          : sel.mode === "auto"
                                            ? "Acts inside its write zone; other changes need approval."
                                            : "Every change waits for approval.",
                                      control: (
                                        <Badge variant="outline">
                                          {sel.mode === "full"
                                            ? "Full"
                                            : sel.mode === "auto"
                                              ? "Automatic"
                                              : "Supervised"}
                                        </Badge>
                                      ),
                                    },
                                    {
                                      icon: MessageSquare,
                                      label: "Chat",
                                      hint: sel.freshChat
                                        ? "Each run opens its own chat."
                                        : "Runs append to this agent's one chat tab.",
                                      control: (
                                        <Switch
                                          checked={!!sel.freshChat}
                                          onCheckedChange={(v) =>
                                            setFreshChatMode(sel.id, v)
                                          }
                                          aria-label="new chat per run"
                                        />
                                      ),
                                    },
                                    {
                                      icon: FolderOpen,
                                      label: "Context",
                                      hint: "Folders and files it can read during a run.",
                                      control: (
                                        <span className="max-w-56 truncate text-xs text-muted-foreground">
                                          {sel.context || "None"}
                                        </span>
                                      ),
                                    },
                                  ] as const
                                ).map((row, i) => (
                                  <div key={row.label}>
                                    {i > 0 && <Separator />}
                                    <div className="flex items-center justify-between gap-4 py-3">
                                      <div className="flex items-start gap-3">
                                        <row.icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                        <div className="min-w-0">
                                          <div className="text-xs font-medium">
                                            {row.label}
                                          </div>
                                          <div className="mt-0.5 text-micro text-muted-foreground">
                                            {row.hint}
                                          </div>
                                        </div>
                                      </div>
                                      <div className="shrink-0">
                                        {row.control}
                                      </div>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          </TabsContent>

                          <TabsContent value="runs" className="mt-4">
                            {/* held actions — an "ask me first" agent is
                                stuck until someone answers these */}
                            {pending.length > 0 && (
                              <div className="mb-4 space-y-2 px-1">
                                <div className="flex items-center gap-1.5 text-micro font-medium uppercase tracking-wide text-amber-600 dark:text-amber-500">
                                  <Hand className="h-3.5 w-3.5" />
                                  Waiting for your approval
                                </div>
                                {pending.map((a) => (
                                  <div
                                    key={a.id}
                                    className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3"
                                  >
                                    <div className="text-xs">
                                      Wants to run{" "}
                                      <span className="font-medium">
                                        {a.tool}
                                      </span>
                                    </div>
                                    <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background/70 px-2.5 py-2 font-mono text-micro text-muted-foreground">
                                      {a.params.length > 400
                                        ? a.params.slice(0, 400) + "…"
                                        : a.params}
                                    </pre>
                                    <div className="flex gap-2">
                                      <Button
                                        size="sm"
                                        className="h-8 rounded-lg text-xs"
                                        onClick={() => void decide(a, true)}
                                      >
                                        <Check className="mr-1 h-3.5 w-3.5" />
                                        Approve
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-8 rounded-lg text-xs"
                                        onClick={() => void decide(a, false)}
                                      >
                                        Reject
                                      </Button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                            <div className="flex items-center justify-between gap-3 px-1 pb-2">
                              <span className="text-micro font-medium uppercase tracking-wide text-muted-foreground">
                                Recent runs
                              </span>
                              {runRows.length > 0 && (
                                <div className="relative">
                                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
                                  <Input
                                    value={runQuery}
                                    onChange={(e) =>
                                      setRunQuery(e.target.value)
                                    }
                                    placeholder="Filter runs…"
                                    aria-label="Filter runs"
                                    className="h-7 w-44 rounded-md pl-7 text-micro"
                                  />
                                </div>
                              )}
                            </div>
                            {(() => {
                              const q = runQuery.trim().toLowerCase()
                              const shown = q
                                ? runRows.filter((r) =>
                                    `${r.status} ${r.fired_by} ${r.result ?? ""} ${r.error ?? ""}`
                                      .toLowerCase()
                                      .includes(q)
                                  )
                                : runRows
                              if (runRows.length === 0)
                                return (
                                  <div className="px-1 py-6 text-micro text-muted-foreground">
                                    {sel.trigger === "manual"
                                      ? "No runs yet — press Run now to try it."
                                      : "No runs yet — it will run on its own when its trigger fires, or press Run now to try it."}
                                  </div>
                                )
                              if (shown.length === 0)
                                return (
                                  <div className="px-1 py-6 text-micro text-muted-foreground">
                                    No runs match &ldquo;{runQuery.trim()}&rdquo;.
                                  </div>
                                )
                              return (
                                <div className="space-y-2 px-1">
                                  {shown.map((r) => {
                                  const st =
                                    RUN_STATUS[r.status] ?? RUN_STATUS.skipped
                                  const expanded = expandedRun === r.id
                                  const stamp = r.created_at
                                    ? new Date(
                                        r.created_at * 1000
                                      ).toLocaleString()
                                    : undefined
                                  return (
                                    <div
                                      key={r.id}
                                      className="rounded-xl border border-border/60 bg-card px-3.5 py-2.5 transition-colors hover:bg-accent/40"
                                    >
                                      <div className="flex items-center justify-between gap-3">
                                        <div className="flex min-w-0 items-center gap-2">
                                          <Badge
                                            variant="outline"
                                            className={cn(
                                              "shrink-0 gap-1 rounded-md px-1.5 py-0 text-micro font-medium",
                                              st.cls
                                            )}
                                          >
                                            <st.icon
                                              className={cn(
                                                "h-3 w-3",
                                                r.status === "running" &&
                                                  "animate-spin"
                                              )}
                                            />
                                            {r.status.replace(/_/g, " ")}
                                          </Badge>
                                          <span className="truncate text-micro text-muted-foreground">
                                            {r.fired_by.replace(/_/g, " ")}
                                          </span>
                                        </div>
                                        <time
                                          title={stamp}
                                          className="shrink-0 text-micro tabular-nums text-muted-foreground"
                                        >
                                          {runWhen(r.created_at)}
                                        </time>
                                      </div>
                                      {(r.error || r.result) && (
                                        <div
                                          role="button"
                                          tabIndex={0}
                                          title={
                                            expanded ? "Collapse" : "Expand"
                                          }
                                          onClick={() =>
                                            setExpandedRun(
                                              expanded ? null : r.id
                                            )
                                          }
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter")
                                              setExpandedRun(
                                                expanded ? null : r.id
                                              )
                                          }}
                                          className={cn(
                                            "mt-2 cursor-pointer overflow-hidden rounded-md px-2.5 py-2 text-micro leading-relaxed",
                                            !expanded && "line-clamp-3",
                                            r.error
                                              ? "bg-destructive/10 text-destructive"
                                              : "bg-muted/50 text-muted-foreground"
                                          )}
                                        >
                                          {/* run summaries are markdown —
                                              same renderer as chat */}
                                          <Markdown
                                            text={r.error ?? r.result ?? ""}
                                          />
                                        </div>
                                      )}
                                    </div>
                                  )
                                })}
                                </div>
                              )
                            })()}
                          </TabsContent>
                        </Tabs>
                      </>
                    )}
                    {!sel && <Skeleton />}
                  </div>
                )}
              </ResizablePanel>
            </ResizablePanelGroup>
          </TabsContent>

          <TabsContent
            value="settings"
            className="m-0 min-h-0 flex-1 overflow-auto p-4 data-[state=inactive]:hidden"
          >
            <AgentsEngineSettings />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
