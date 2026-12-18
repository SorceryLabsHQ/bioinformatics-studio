/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, type ReactNode } from "react"
import { Layers, Zap } from "lucide-react"
import { useChat, watchModelCatalog, type Chat } from "@/stores/chat"
import { useAgent } from "@/stores/agent"
import { useAuth } from "@/stores/auth"
import { useUi } from "@/stores/ui"
import { useEntitlement, isPaidPlan } from "@/lib/plan"
import { LABS_URL } from "@/lib/config"
import type { MessageMeta, PermissionMode } from "@/lib/api"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { MessageList } from "./message-list"
import { ChatInput } from "./chat-input"
import { TurnView } from "./turn-view"
import { ReviewBar } from "./review-bar"
import { QueuePanel } from "./queue-panel"
import { ModeSelect } from "./mode-select"
import { ModelSelect } from "./model-select"
import { useMeteredRearm } from "./metered-rearm"
import { AgentSettings } from "./agent-settings"
import { AgentsDialog } from "./agents-dialog"
import { BLogoIcon } from "@/components/b-logo-icon"
import { Separator } from "@/components/ui/separator"

/* "12.4k" — one decimal under a thousand tokens, whole-k past it */
function fmtK(v: number): string {
  if (v < 1000) return `${v}`
  const k = v / 1000
  return `${k < 100 ? k.toFixed(1) : Math.round(k)}k`
}



/** One composer stat — lucide icon + value in the mode/model
 *  selects' own type (font-mono text-micro), tooltip explaining what
 *  the number measures. Bare digits mean nothing on their own. */
function StatChip({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex cursor-default items-center gap-1 rounded px-1 py-0.5 font-mono text-micro leading-none text-muted-foreground hover:bg-accent/60">
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{title}</TooltipContent>
    </Tooltip>
  )
}



/** One chat's conversation — messages, live turn, composer with the
 *  armed-context controls. Shared by the side panel (below its tab
 *  strip) and the standalone ?chat-window so a popped-out chat is the
 *  same surface, not a cut-down copy. */
export function ChatConversation({ chat }: { chat: Chat }) {
  useEffect(() => watchModelCatalog(), [])
  const flags = useChat((s) => s.flags)
  const models = useChat((s) => s.models)
  const hosted = useChat((s) => s.hosted)
  const user = useAuth((s) => s.user)
  const labsUrl = useAuth((s) => s.labsUrl)
  const ent = useEntitlement(user?.firebase_uid)
  const plan = ent?.plan ?? null
  /* credit-aware gate: spendable balance is the real gate for hosted
   * models — a free-plan user with purchased/granted topup credits can
   * spend them, a paid user at zero can't (the gateway 402s either
   * way; this just makes the UX honest ahead of the send). Only when
   * the balance is unknown (no entitlement doc yet / read failed) does
   * the raw plan decide — paid plans always carry credit grants. */
  const credits = ent?.credits ?? null
  const freePlan = credits !== null ? credits <= 0 : !isPaidPlan(plan)
  /* a metered model left armed from a paid period (or a pre-resolution
   * pick) re-arms to a runnable row — but only once the entitlement
   * has RESOLVED (ent !== null); re-arming in the loading window would
   * clobber a paid user's pick before the plan reads back pro. */
  useMeteredRearm(chat.session.id, chat.session.model, freePlan, ent !== null)
  const running = useAgent(
    (s) => s.turns[chat.session.id]?.running ?? false
  )
  /* composer stats — the last assistant row's usage drives both the
   *  ctx chip (prompt_tokens vs the armed model's context_length)
   *  and the cache chip (cached_tokens = the prompt subset the
   *  provider's context cache served); per-message timing + the
   *  full stats live next to the reply's copy/fork actions */
  let promptTokens: number | null = null
  /* null = the provider's usage didn't report the field at all; 0 =
   *  it reports caching and this turn missed — the chip stays so a
   *  wired-but-missing cache reads differently from an unwired one */
  let cachedTokens: number | null = null
  for (const m of chat.messages)
    if (m.role === "assistant" && m.meta?.model === chat.session.model &&
        m.meta?.usage?.prompt_tokens != null) {
      promptTokens = m.meta.usage.prompt_tokens
      cachedTokens = m.meta.usage.cached_tokens ?? null
    }
  const selectedModel = models.find((m) => m.name === chat.session.model)
  const ctxLen = selectedModel?.context_length
  /* plan gate — a metered model can stay armed (catalog default, or
   * armed before the plan resolved); the picker locks it on a free
   * plan, and sends short-circuit here so it can never actually run.
   * Rows the catalog doesn't know (no `free` flag) pass through — the
   * gateway meters those and a credit-less account 402s honestly. */
  const guardedSend = (text: string, meta?: MessageMeta) => {
    const spec = meta?.model ?? chat.session.model
    const info = models.find((m) => m.name === spec)
    if (freePlan && info?.free === false) {
      useChat
        .getState()
        .setError(
          chat.session.id,
          `${info.name} needs credits — pick a free model, buy credits or upgrade to a paid plan`
        )
      return
    }
    void useChat.getState().send(chat.session.id, text, meta)
  }
  return (
    <>
      {chat.error && (
        <div className="border-b border-destructive/40 bg-destructive/10 px-2 py-1 text-micro text-destructive">
          {chat.error}
          {/paid plan/.test(chat.error) && (
            <>
              <a
                href={`${labsUrl ?? LABS_URL}/pricing`}
                target="_blank"
                rel="noreferrer"
                className="ml-1.5 font-medium underline underline-offset-2"
              >
                Upgrade to Pro →
              </a>
              <button
                type="button"
                onClick={() =>
                  useUi.getState().setSettingsOpen(true, "integrations")
                }
                className="ml-2 font-medium underline underline-offset-2"
              >
                or use a local model →
              </button>
            </>
          )}
        </div>
      )}

      <MessageList
        messages={chat.messages}
        sessionId={chat.session.id}
        running={running}
        onPrompt={(text) => guardedSend(text, {})}
      >
        <TurnView sessionId={chat.session.id} />
      </MessageList>

      <ReviewBar sessionId={chat.session.id} />

      <QueuePanel sessionId={chat.session.id} messages={chat.messages} />

      <ChatInput
        draft={chat.draft}
        sending={chat.sending}
        running={running}
        onDraft={(t) => useChat.getState().setDraft(chat.session.id, t)}
        onSend={(text, meta) => guardedSend(text, meta)}
        onStop={() => void useChat.getState().stop(chat.session.id)}
        freeModel={
          models.find((m) => m.name === chat.session.model)?.free
            ? chat.session.model
            : null
        }
        controls={
          <>
            {/* mode is a global flag (PATCH /flags); model is
                per-chat (PATCH /sessions/{id}) — both live in the
                composer so the armed context is always visible */}
            <AgentsDialog
              trigger={
                <button
                  aria-label="agents"
                  title="Agents"
                  data-tour="agents"
                  className="flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                >
                  <BLogoIcon className="h-3.5 w-3.5" />
                </button>
              }
            />
            <AgentSettings
              flags={flags}
              onPatch={(patch) =>
                void useChat.getState().patchFlags(patch)
              }
            />
            <ModeSelect
              mode={flags.permission_mode}
              onMode={(m) =>
                void useChat.getState().patchFlags({
                  permission_mode: m as PermissionMode,
                })
              }
            />
            <Separator orientation="vertical" className="self-stretch" />
            <ModelSelect
              key={chat.session.id}
              /* a metered model left armed from a paid period is not
               * shown as the selection on a free plan — the trigger
               * falls to the placeholder while the re-arm hook moves
               * the chat to a runnable row */
              model={
                freePlan && selectedModel?.free === false
                  ? null
                  : chat.session.model
              }
              models={models}
              hosted={hosted}
              freePlan={freePlan}
              upgradeUrl={`${labsUrl ?? LABS_URL}/pricing`}
              onOpen={() => void useChat.getState().refreshModels()}
              onModel={(m) =>
                void useChat.getState().setModel(chat.session.id, m)
              }
            />
            {(cachedTokens != null ||
              (promptTokens != null && ctxLen != null)) && (
              <span className="ml-auto flex items-center gap-1">
                <TooltipProvider delayDuration={300}>
                  {cachedTokens != null && (
                    <StatChip
                      title={
                        cachedTokens > 0
                          ? `${cachedTokens.toLocaleString()} prompt tokens served from the provider's context cache — cheaper input`
                          : "context cache — 0 hit this request (first turns seed the cache; hits show on repeats)"
                      }
                    >
                      <Zap
                        className={
                          cachedTokens > 0 ? "size-3 text-emerald-500" : "size-3"
                        }
                      />
                      cached {fmtK(cachedTokens)}
                    </StatChip>
                  )}
                  {promptTokens != null && ctxLen != null && (
                    <StatChip
                      title={`${promptTokens.toLocaleString()} tokens in the last prompt, of the model's ${fmtK(ctxLen)} context window`}
                    >
                      <Layers className="size-3" />
                      {fmtK(promptTokens)}/{fmtK(ctxLen)}
                    </StatChip>
                  )}
                </TooltipProvider>
              </span>
            )}
          </>
        }
      />
    </>
  )
}

