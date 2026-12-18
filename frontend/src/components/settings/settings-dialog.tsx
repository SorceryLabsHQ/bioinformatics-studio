/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import {
  CircleUserRound,
  Dices,
  Globe,
  GraduationCap,
  HardDrive,
  Palette,
  Bell,
  Puzzle,
  ShieldCheck,
  Check,
  ChevronRight,
  Cpu,
  FolderOpen,
  ImageUp,
  Loader2,
  LogOut,
  Sparkles,
  type LucideIcon,
} from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { useTheme } from "@/components/theme-provider"
import {
  ACCENTS,
  FONTS,
  FONT_SIZES,
  setAccent,
  setFont,
  setFontSize,
  setNodePattern,
  storedRuneCollapse,
  setRuneCollapse,
  applyAccent,
  useResolvedMode,
  storedAccent,
  storedFont,
  storedFontSize,
  storedNodePattern,
  setStatsVisible,
  setStatsCell,
  useStatsVisible,
  STAT_CELLS,
  setUiStyle,
  storedUiStyle,
  UI_STYLES,
  THEME_DEFAULT_FONT,
  type UiStyleId,
} from "@/lib/appearance"
import { Switch } from "@/components/ui/switch"
import { NODE_PATTERNS } from "@/components/editor/canvas/model/dtypes"
import { UserAvatar, refreshProfileSeed } from "@/components/user-avatar"
import { avatarSvg } from "@/lib/avatar"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { api, type IntegrationStatus, type Profile, type StorageInfo } from "@/lib/api"
import { LABS_URL } from "@/lib/config"
import { useAppVersion } from "@/lib/desktop-update"
import { firebaseIdToken } from "@/lib/firebase"
import { toast } from "sonner"
import { useAuth } from "@/stores/auth"
import { useChat } from "@/stores/chat"
import { useUi } from "@/stores/ui"
import { RemoteSection } from "@/components/settings/remote-section"
import { TutorialsSection } from "@/components/settings/tutorials-section"
import {
  NotificationBadge,
  NotificationsHeaderAction,
  NotificationsPanel,
} from "@/components/layout/panels/notifications-panel"

type Section = "account" | "storage" | "appearance" | "notifications" | "integrations" | "remote" | "tutorials" | "logs" | "license"

const NAV: { id: Section; icon: LucideIcon; label: string }[] = [
  { id: "account", icon: CircleUserRound, label: "Account" },
  { id: "storage", icon: HardDrive, label: "Storage" },
  { id: "appearance", icon: Palette, label: "Appearance" },
  { id: "notifications", icon: Bell, label: "Notifications" },
  { id: "integrations", icon: Puzzle, label: "Integrations" },
  { id: "remote", icon: Globe, label: "Remote access" },
  { id: "tutorials", icon: GraduationCap, label: "Tutorials" },
]



function ThemeCard({
  label,
  active,
  onClick,
  children,
}: {
  label: string
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button onClick={onClick} className="group w-40 text-left">
      <div
        className={cn(
          "relative overflow-hidden rounded-lg border border-border transition-colors",
          active ? "ring-2 ring-primary border-primary" : "group-hover:border-foreground/30"
        )}
      >
        {children}
        {active && (
          <div className="absolute bottom-1.5 right-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <Check className="h-3 w-3" />
          </div>
        )}
      </div>
      <div className="mt-1.5 text-center text-xs text-foreground">{label}</div>
    </button>
  )
}

function MiniMock({ side }: { side: "light" | "dark" | "split" }) {
  const bar = (w: string, i: number) => (
    <div key={i} className={cn("h-1 rounded-sm bg-muted-foreground/40", w)} />
  )
  const half = (dark: boolean) => (
    <div className={cn("flex h-full flex-1 gap-1 p-1.5", dark ? "bg-neutral-900" : "bg-white")}>
      <div className="flex w-1/4 flex-col gap-1">
        <div className="mb-0.5 flex gap-0.5">
          <div className="h-1 w-1 rounded-full bg-red-400" />
          <div className="h-1 w-1 rounded-full bg-yellow-400" />
          <div className="h-1 w-1 rounded-full bg-green-400" />
        </div>
        {["w-full", "w-4/5", "w-full"].map(bar)}
      </div>
      <div className={cn("flex flex-1 flex-col gap-1 rounded-sm p-1", dark ? "bg-neutral-800" : "bg-neutral-100")}>
        {["w-full", "w-3/4", "w-full", "w-1/2"].map(bar)}
      </div>
    </div>
  )
  return (
    <div className="flex h-24 overflow-hidden">
      {side === "split" ? (
        <>
          {half(false)}
          {half(true)}
        </>
      ) : (
        half(side === "dark")
      )}
    </div>
  )
}

/* each skin's mock is a swatch config, not bespoke markup — bg tint,
 * panel surface, border color/width, bar ink, accent chip, plus the
 * signature touches (neo hard shadow, ll offset shadow) */
type StyleSwatch = {
  bg: string
  panel: string
  border: string
  bw?: number
  radius?: number
  bar: string
  accent: string
  accentBorder?: string
  shadow?: string
  mono?: boolean
}
const STYLE_SWATCH: Record<UiStyleId, StyleSwatch> = {
  ed: {
    bg: "#fafafa", panel: "#fff", border: "#a3a3a3", bw: 1,
    bar: "rgba(38,38,38,.6)", accent: "#262626",
  },
  neo: {
    bg: "#d5e6ff", panel: "#fff", border: "#000", bw: 2, radius: 3,
    bar: "rgba(0,0,0,.7)", accent: "#5c8dff", accentBorder: "#000",
    shadow: "3px 3px 0 0 #000",
  },
  ll: {
    bg: "#a8c8bb", panel: "#f8f5ee", border: "#8e887f", bw: 1,
    radius: 3, bar: "rgba(74,67,60,.5)", accent: "#df6b3c",
    accentBorder: "#2a2420", shadow: "1.5px 1.5px 0 0 rgba(74,66,60,.35)",
  },
}

function StyleMock({ v }: { v: UiStyleId }) {
  const s = STYLE_SWATCH[v]
  const bar = (w: string, i: number) => (
    <div
      key={i}
      className={cn("h-1", w)}
      style={{ background: s.bar, borderRadius: s.radius ?? 2 }}
    />
  )
  const panelStyle: React.CSSProperties = {
    background: s.panel,
    border: `${s.bw ?? 1}px solid ${s.border}`,
    borderRadius: s.radius ?? 3,
    boxShadow: s.shadow,
    fontFamily: s.mono ? "ui-monospace, monospace" : undefined,
  }
  return (
    <div className="flex h-24 gap-1.5 p-1.5" style={{ background: s.bg }}>
      <div className="flex w-1/3 flex-col gap-1 p-1" style={panelStyle}>
        {["w-full", "w-4/5", "w-full"].map(bar)}
      </div>
      <div className="flex flex-1 flex-col gap-1 p-1.5" style={panelStyle}>
        <div
          className="mb-0.5 h-2 w-2/3"
          style={{ background: s.bar, borderRadius: s.radius ?? 2 }}
        />
        {["w-full", "w-3/4", "w-1/2"].map(bar)}
        <div
          className="mt-auto h-2.5 w-8"
          style={{
            background: s.accent,
            border: s.accentBorder ? `1px solid ${s.accentBorder}` : undefined,
            borderRadius: s.radius ?? 2,
          }}
        />
      </div>
    </div>
  )
}

function AppearanceSection() {
  const { theme, setTheme } = useTheme()
  const mode = useResolvedMode()
  const [accent, setAccentState] = useState(storedAccent)
  const [font, setFontState] = useState(storedFont)
  const [fontSize, setFontSizeState] = useState(storedFontSize)
  const [nodePattern, setNodePatternState] = useState(storedNodePattern)
  const [runeCollapse, setRuneCollapseState] = useState(storedRuneCollapse)
  const [uiStyle, setUiStyleState] = useState(storedUiStyle)
  const styleLabel = UI_STYLES.find((s) => s.id === uiStyle)?.label ?? "theme"
  const { visible: statsVisible, cells: statsCells } = useStatsVisible()

  // Accent follows the resolved mode — re-derive whenever light/dark flips.
  useEffect(() => {
    applyAccent(accent, mode)
  }, [accent, mode])

  return (
    <div className="space-y-8">
      <section>
        <h3 className="mb-3 text-sm font-medium">Theme</h3>
        <p className="mb-4 text-xs text-muted-foreground">Customize your UI theme</p>
        <div className="flex gap-4">
          <ThemeCard label="Light" active={theme === "light"} onClick={() => setTheme("light")}>
            <MiniMock side="light" />
          </ThemeCard>
          <ThemeCard label="Dark" active={theme === "dark"} onClick={() => setTheme("dark")}>
            <MiniMock side="dark" />
          </ThemeCard>
          <ThemeCard label="System" active={theme === "system"} onClick={() => setTheme("system")}>
            <MiniMock side="split" />
          </ThemeCard>
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">UI style</h3>
        <p className="mb-4 text-xs text-muted-foreground">Overall component styling</p>
        <div className="flex flex-wrap gap-4">
          {UI_STYLES.map((s) => (
            <ThemeCard
              key={s.id}
              label={s.label}
              active={uiStyle === s.id}
              onClick={() => {
                setUiStyleState(s.id)
                setUiStyle(s.id)
              }}
            >
              <StyleMock v={s.id} />
            </ThemeCard>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Accent color</h3>
        <p className="mb-4 text-xs text-muted-foreground">Choose your accent color</p>
        <div className="flex gap-3">
          {ACCENTS.map((a) => (
            <button
              key={a.id}
              title={a.label}
              onClick={() => {
                setAccentState(a.id)
                setAccent(a.id)
              }}
              className="flex h-7 w-7 items-center justify-center rounded-full border border-border text-white transition-transform hover:scale-110"
              style={
                a.id === "auto"
                  ? {
                      background:
                        "linear-gradient(135deg, oklch(0.985 0 0) 50%, oklch(0.205 0 0) 50%)",
                    }
                  : { backgroundColor: mode === "dark" ? a.dark : a.light }
              }
            >
              {accent === a.id && <Check className="h-4 w-4" />}
            </button>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Font style</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          Choose your font style — the dashed chip is the {styleLabel} default; “Default”
          always picks it.
        </p>
        <div className="flex flex-wrap gap-3">
          {FONTS.map((f) => {
            const themeDefault = f.id === THEME_DEFAULT_FONT[uiStyle]
            const selected = font === f.id
            return (
              <button
                key={f.id}
                title={themeDefault ? `${f.name} — ${styleLabel} default` : f.name}
                onClick={() => {
                  setFontState(f.id)
                  setFont(f.id)
                }}
                className={cn(
                  "flex h-9 w-12 items-center justify-center rounded-md border border-border text-sm transition-colors",
                  themeDefault && "border-2 border-dashed border-primary/60",
                  selected && "border-primary bg-accent"
                )}
                style={{ fontFamily: f.value }}
              >
                {f.label}
              </button>
            )
          })}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Font size</h3>
        <p className="mb-4 text-xs text-muted-foreground">Scale the whole interface</p>
        <div className="flex gap-3">
          {FONT_SIZES.map((f) => (
            <button
              key={f.id}
              title={`${f.px}px`}
              onClick={() => {
                setFontSizeState(f.id)
                setFontSize(f.id)
              }}
              className={cn(
                "flex h-9 w-16 flex-col items-center justify-center gap-0.5 rounded-md border border-border transition-colors",
                fontSize === f.id && "border-primary bg-accent"
              )}
            >
              <span className="text-sm leading-none" style={{ fontSize: f.px }}>Ag</span>
              <span className="text-micro text-muted-foreground">{f.px}px</span>
            </button>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Node pattern</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          Header texture on canvas nodes — shown here in python blue
        </p>
        <div className="flex gap-3">
          {NODE_PATTERNS.map((p) => (
            <button
              key={p.id}
              title={p.label}
              onClick={() => {
                setNodePatternState(p.id)
                setNodePattern(p.id)
              }}
              className={cn(
                "flex w-20 flex-col items-center gap-1.5 rounded-md border border-border p-1.5 transition-colors",
                nodePattern === p.id && "border-primary bg-accent"
              )}
            >
              {/* mini node header — same tint the canvas computes for a
               * python script node, so the swatch is the real look */}
              <div
                className="flex h-8 w-full items-center justify-center rounded-sm border border-border/60"
                style={p.tile("color-mix(in srgb, #3b82f6 18%, transparent)")}
              >
                <span className="text-[9px] font-medium text-muted-foreground">
                  Node
                </span>
              </div>
              <span className="text-micro text-muted-foreground">{p.label}</span>
            </button>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Node suggestions</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          RUNE ghost previews — collapse the cards when the fan is large
        </p>
        <div className="flex gap-2">
          {[
            { n: 0, label: "never" },
            { n: 2, label: "when 2+" },
            { n: 3, label: "when 3" },
          ].map((o) => (
            <button
              key={o.n}
              onClick={() => {
                setRuneCollapseState(o.n)
                setRuneCollapse(o.n)
              }}
              className={cn(
                "rounded-md border border-border px-3 py-1.5 text-xs transition-colors",
                runeCollapse === o.n && "border-primary bg-accent"
              )}
            >
              {o.label}
            </button>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Terminal stats</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          CPU, RAM, server IP and live status in the bottom toolbar
        </p>
        <div className="flex max-w-md items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm">Show system stats</div>
            <div className="text-xs text-muted-foreground">
              Live machine stats next to terminal tabs
            </div>
          </div>
          <Switch
            checked={statsVisible}
            onCheckedChange={(v) => setStatsVisible(v)}
          />
        </div>
        <div
          className={cn(
            "mt-3 max-w-md rounded-lg border border-border",
            !statsVisible && "pointer-events-none opacity-50"
          )}
        >
          {STAT_CELLS.map((c) => (
            <div
              key={c.id}
              className="flex items-center justify-between gap-4 border-b border-border px-4 py-2.5 last:border-b-0"
            >
              <span className="font-mono text-xs tracking-wider text-muted-foreground">
                {c.label}
              </span>
              <Switch
                size="sm"
                checked={statsCells.has(c.id)}
                onCheckedChange={(v) => setStatsCell(c.id, v)}
              />
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

/* Editable profile fields on the Labs users/{uid} doc — mirrors the
 * editable set in sorcery-labs (lib/user.ts); plan/createdAt stay
 * server-controlled. Display name flows through saveName → `name`. */
const LABS_FIELD_GROUPS: {
  id: string
  label: string
  fields: { key: string; label: string }[]
}[] = [
  {
    id: "about",
    label: "About",
    fields: [
      { key: "bio", label: "Bio" },
      { key: "university", label: "University" },
      { key: "department", label: "Department" },
      { key: "country", label: "Country" },
    ],
  },
  {
    id: "links",
    label: "Links & socials",
    fields: [
      { key: "github", label: "GitHub" },
      { key: "website", label: "Website" },
      { key: "linkedin", label: "LinkedIn" },
      { key: "twitter", label: "Twitter" },
      { key: "orcid", label: "ORCID" },
    ],
  },
]
const LABS_FIELDS = LABS_FIELD_GROUPS.flatMap((g) => g.fields)

function AccountSection() {
  const user = useAuth((s) => s.user)
  const labsUrl = useAuth((s) => s.labsUrl)
  const appVersion = useAppVersion()
  const [profile, setProfile] = useState<Profile | null>(null)
  const [name, setName] = useState("")
  const [saved, setSaved] = useState(false)
  const [labsDoc, setLabsDoc] = useState<Record<string, unknown> | null>(null)
  const [labsDraft, setLabsDraft] = useState<Record<string, string>>({})
  const [labsErr, setLabsErr] = useState(false)
  const [labsSaved, setLabsSaved] = useState(false)

  /* The owner's Firebase token authorizes every Labs read/write — the
   * backend re-verifies it against the linked uid before touching
   * Firestore. null → dead session, caller turns it into a toast. */
  const labsCall = <T,>(fn: (t: string) => Promise<T>) =>
    firebaseIdToken().then((t) => {
      if (!t) throw new Error("firebase session expired")
      return fn(t)
    })

  useEffect(() => {
    if (!user?.firebase_uid) return
    setLabsErr(false)
    void labsCall((t) => api.labsProfile(t))
      .then((r) => {
        const d = r.doc
        setLabsDoc(d)
        const draft: Record<string, string> = {}
        for (const f of LABS_FIELDS)
          draft[f.key] = typeof d[f.key] === "string" ? (d[f.key] as string) : ""
        setLabsDraft(draft)
        /* the canonical name fills an untouched local display_name */
        if (typeof d.name === "string" && d.name) setName((cur) => cur || d.name as string)
      })
      .catch(() => setLabsErr(true))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.firebase_uid])

  useEffect(() => {
    api.profile().then((p) => {
      setProfile(p)
      setName(p.display_name ?? "")
    }).catch(() => {})
  }, [])

  const saveName = () => {
    const trimmed = name.trim()
    if (trimmed === (profile?.display_name ?? "")) return
    api.updateProfile({ display_name: trimmed || undefined })
      .then((p) => { setProfile(p); setSaved(true); setTimeout(() => setSaved(false), 1500) })
      .catch(() => {})
    /* display name is canonical on Labs — mirror it there too */
    if (user?.firebase_uid)
      void labsCall((t) => api.updateLabsProfile({ name: trimmed }, t))
        .then(() => setLabsDoc((d) => (d ? { ...d, name: trimmed } : d)))
        .catch(() =>
          toast.error(
            "Name saved here but couldn't sync to Sorcery — sign out and back in to refresh your session."
          )
        )
  }

  const saveLabs = () => {
    const changed: Record<string, string> = {}
    for (const f of LABS_FIELDS) {
      const v = (labsDraft[f.key] ?? "").trim()
      if (v !== String(labsDoc?.[f.key] ?? "")) changed[f.key] = v
    }
    if (!Object.keys(changed).length) return
    void labsCall((t) => api.updateLabsProfile(changed, t))
      .then(() => {
        setLabsDoc((d) => ({ ...(d ?? {}), ...changed }))
        setLabsSaved(true)
        setTimeout(() => setLabsSaved(false), 1500)
      })
      .catch(() =>
        toast.error(
          "Couldn't update your Sorcery profile — sign out and back in to refresh your Sorcery session."
        )
      )
  }

  /* Best-effort mirror of an avatar change to Sorcery Labs — the
   * storage blob + Firestore doc are canonical across Sorcery apps.
   * Local (non-linked) accounts skip quietly; a linked account that
   * can't push is told — a dead Firebase session otherwise fails
   * invisibly and Labs never sees the new avatar. */
  const pushToLabs = (blob: Blob) => {
    if (!user?.firebase_uid) return
    void labsCall((t) => api.pushAvatarLabs(blob, t))
      .catch(() =>
        toast.error(
          "Avatar saved here but couldn't sync to Sorcery — sign out and back in to refresh your Sorcery session."
        )
      )
  }

  const regenAvatar = () => {
    const seed =
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`
    api.updateProfile({ avatar_seed: seed, avatar_url: "" })
      .then((p) => { setProfile(p); refreshProfileSeed() })
      .catch(() => {})
    pushToLabs(new Blob([avatarSvg(seed)], { type: "image/svg+xml" }))
  }

  const uploadAvatar = (f: File | undefined) => {
    if (!f) return
    api.uploadAvatar(f)
      .then((p) => { setProfile(p); refreshProfileSeed() })
      .catch(() => {})
    pushToLabs(f)
  }

  const shownName = profile?.display_name || user?.username || profile?.username || "…"
  /* identity shows ONCE — under the avatar. Labs' handle is the same
   * value the local Username field used to repeat, and email moves up
   * here too, so neither needs a disabled input pretending to be a
   * field */
  const handle =
    String(labsDoc?.username ?? "") || user?.username || profile?.username
  const email = typeof labsDoc?.email === "string" ? labsDoc.email : ""
  const planName = String(labsDoc?.plan ?? "free")
  const paidPlan = planName !== "free"
  const labsDirty = LABS_FIELDS.some(
    (f) => (labsDraft[f.key] ?? "").trim() !== String(labsDoc?.[f.key] ?? "")
  )

  return (
    <div className="space-y-8">
      <section>
        <h3 className="mb-3 text-sm font-medium">Profile</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          How you appear in Sorcery Studio.
        </p>
        <div className="space-y-5">
          <div className="max-w-lg overflow-hidden rounded-xl border border-border">
            <div className="flex items-center gap-4 p-4">
              <UserAvatar className="h-16 w-16 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{shownName}</span>
                  <Badge
                    variant="secondary"
                    className={cn(
                      "text-micro",
                      paidPlan &&
                        "border-transparent bg-amber-500/15 text-amber-600 dark:text-amber-400"
                    )}
                  >
                    {planName}
                  </Badge>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="truncate">
                    {[handle ? `@${handle}` : null, email || null]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {(handle || email) && <span>·</span>}
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-0.5",
                      user && "text-emerald-600 dark:text-emerald-400"
                    )}
                  >
                    {user && <Check className="h-3 w-3" />}
                    {user ? "signed in" : "signed out"}
                  </span>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1 border-t border-border/60 bg-muted/30 px-3 py-1.5">
              <Button
                size="sm" variant="ghost"
                className="h-7 gap-1.5 px-2 text-micro text-muted-foreground"
                onClick={regenAvatar}
              >
                <Dices className="h-3 w-3" /> new avatar
              </Button>
              <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-micro text-muted-foreground hover:bg-accent">
                <ImageUp className="h-3 w-3" /> upload image
                <input
                  type="file" accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={(e) => { uploadAvatar(e.target.files?.[0]); e.target.value = "" }}
                />
              </label>
              {user?.firebase_uid && !paidPlan && (
                <a
                  data-track="upgrade-settings"
                  href={`${labsUrl ?? LABS_URL}/pricing`}
                  target="_blank"
                  rel="noreferrer"
                  className="ml-auto inline-flex items-center gap-1 font-mono text-micro text-primary underline-offset-2 hover:underline"
                >
                  <Sparkles className="h-3 w-3" /> upgrade
                </a>
              )}
            </div>
          </div>
          <div className="max-w-lg space-y-1.5">
            <Label className="text-xs text-muted-foreground">Display name</Label>
            <div className="flex gap-2">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && saveName()}
                placeholder={user?.username ?? "display name"}
              />
              <Button
                size="sm" variant="secondary" className="h-9 shrink-0 text-caption"
                onClick={saveName}
                disabled={name.trim() === (profile?.display_name ?? "")}
              >
                {saved ? "saved ✓" : "Save"}
              </Button>
            </div>
          </div>
        </div>
      </section>

      {user?.firebase_uid && (
        <section>
          <h3 className="mb-3 text-sm font-medium">Sorcery profile</h3>
          <p className="mb-4 text-xs text-muted-foreground">
            Stored on Sorcery Labs — shared by every Sorcery app.
          </p>
          {labsDoc ? (
            <div className="max-w-lg space-y-5">
              {LABS_FIELD_GROUPS.map((g) => (
                <div key={g.id}>
                  <h4 className="mb-2.5 text-micro font-medium uppercase tracking-wide text-muted-foreground">
                    {g.label}
                  </h4>
                  <div className="grid grid-cols-2 gap-3">
                    {g.fields.map((f) => (
                      <div key={f.key} className="space-y-1.5">
                        <Label className="text-xs text-muted-foreground">{f.label}</Label>
                        <Input
                          value={labsDraft[f.key] ?? ""}
                          onChange={(e) =>
                            setLabsDraft((d) => ({ ...d, [f.key]: e.target.value }))
                          }
                          placeholder={f.label}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              <Button
                size="sm" variant="secondary" className="h-8 shrink-0 text-caption"
                onClick={saveLabs}
                disabled={!labsDirty}
              >
                {labsSaved ? "saved ✓" : "Save to Sorcery"}
              </Button>
            </div>
          ) : labsErr ? (
            <p className="text-xs text-muted-foreground">
              Couldn&apos;t load your Sorcery profile — sign out and back in to
              refresh your Sorcery session.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">Loading…</p>
          )}
        </section>
      )}

      <section>
        <h3 className="mb-3 text-sm font-medium">Sorcery account</h3>
        <div className="flex max-w-lg items-center gap-3 rounded-lg border border-border px-4 py-3">
          <ShieldCheck
            className={cn(
              "h-4 w-4 shrink-0",
              user ? "text-emerald-500" : "text-muted-foreground"
            )}
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs">
              {user
                ? `signed in as ${user.username}`
                : "not signed in"}
            </p>
            <p className="truncate text-micro text-muted-foreground">
              {user
                ? "session verified by the backend"
                : "Sign in to sync settings, licenses, and remote connections."}
              {appVersion && ` · Sorcery Studio v${appVersion}`}
            </p>
          </div>
          <Button size="sm" variant="secondary" className="h-7 shrink-0 gap-1 text-caption" onClick={() => useAuth.getState().logout()}>
            <LogOut className="h-3 w-3" /> Sign out
          </Button>
        </div>
      </section>
    </div>
  )
}

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function StorageSection() {
  const [info, setInfo] = useState<StorageInfo | null>(null)
  const [path, setPath] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    api.storage()
      .then((i) => {
        setInfo(i)
        setPath(i.data_dir)
      })
      .catch((e) => setError(String(e)))
  }, [])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const i = await api.setDataDir(path)
      setInfo(i)
      setPath(i.data_dir)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  if (!info) {
    return (
      <div className="text-sm text-muted-foreground">
        {error ? `Backend unreachable: ${error}` : "Loading…"}
      </div>
    )
  }

  return (
    <div className="space-y-8">
      <section>
        <h3 className="mb-3 text-sm font-medium">Data directory</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          Settings, profile, and workspace state live here. Changing the path copies
          your data to the new location and takes effect immediately.
        </p>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <FolderOpen className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={path}
              onChange={(e) => setPath(e.target.value)}
              disabled={info.env_pinned}
              className="pl-8 font-mono text-xs"
            />
          </div>
          <Button
            size="sm"
            onClick={save}
            disabled={saving || info.env_pinned || path === info.data_dir}
          >
            Apply
          </Button>
        </div>
        {info.env_pinned && (
          <p className="mt-2 text-xs text-muted-foreground">
            Pinned by <code className="font-mono">SORCERY_DATA_DIR</code> — unset it to change from here.
          </p>
        )}
        {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Databases</h3>
        <div className="rounded-lg border border-border">
          {info.databases.map((db) => (
            <div
              key={db.path}
              className="flex items-center justify-between border-b border-border px-3 py-2 last:border-0"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-xs">{db.name}</span>
                  <Badge
                    variant="outline"
                    className="shrink-0 text-micro font-normal"
                  >
                    {db.scope.replace("user:", "")}
                  </Badge>
                </div>
                <div className="truncate text-micro text-muted-foreground">{db.path}</div>
              </div>
              <span className="ml-4 shrink-0 text-xs text-muted-foreground">
                {formatBytes(db.size_bytes)}
              </span>
            </div>
          ))}
          {info.databases.length === 0 && (
            <div className="px-3 py-4 text-xs text-muted-foreground">No databases yet</div>
          )}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          App config: <code className="font-mono">{info.config_path}</code>
        </p>
      </section>
    </div>
  )
}

/* how to start each service — shown under an unreachable-but-enabled
 * integration so the fix is one glance away */
const INTEGRATION_HINTS: Record<string, string> = {
  ollama: "start it with `ollama serve` — pull a model with `ollama pull <name>`",
  vllm: "start it with `vllm serve <model>` — any host:port works, it doesn't have to be this machine",
}

function IntegrationCard({ row, onChanged }: {
  row: IntegrationStatus
  onChanged: (row: IntegrationStatus) => void
}) {
  const [open, setOpen] = useState(row.enabled)
  const [url, setUrl] = useState(row.url ?? "")
  const [busy, setBusy] = useState(false)

  const save = async (enabled: boolean) => {
    const trimmed = url.trim()
    if (enabled && trimmed && !/^https?:\/\//.test(trimmed)) return
    setBusy(true)
    try {
      const next = await api.updateIntegration(row.id, {
        url: trimmed || null,
        enabled,
      })
      onChanged(next)
      // the picker catalog polls on a 60s timer — refresh now so a
      // connect shows its models immediately
      void useChat.getState().refreshModels()
      toast.success(
        enabled
          ? `${row.label} connected — its models are in the chat picker`
          : `${row.label} disconnected`
      )
    } catch (e) {
      toast.error(
        e instanceof Error ? e.message : `couldn't update ${row.label}`)
    } finally {
      setBusy(false)
    }
  }

  const status = !row.enabled
    ? { text: "off", cls: "text-muted-foreground" }
    : row.reachable
      ? { text: "connected", cls: "text-emerald-500" }
      : { text: "unreachable", cls: "text-amber-500" }
  const invalid =
    !!url.trim() && !/^https?:\/\//.test(url.trim())

  return (
    <section className="rounded-lg border border-border">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-3 px-4 py-3 text-left"
      >
        <Cpu className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{row.label}</div>
          <div className="truncate text-xs text-muted-foreground">
            {row.blurb}
          </div>
        </div>
        <span className={cn("font-mono text-micro", status.cls)}>
          {status.text}
        </span>
        <ChevronRight
          className={cn(
            "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90"
          )}
        />
      </button>
      {open && (
        <div className="space-y-3 border-t border-border px-4 py-3">
          <div className="flex gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={row.default_url}
              className="font-mono text-xs"
            />
            {row.enabled ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void save(false)}
              >
                Disconnect
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={busy || invalid}
                onClick={() => void save(true)}
              >
                {busy && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                Connect
              </Button>
            )}
          </div>
          {invalid && (
            <p className="text-xs text-destructive">
              Must be a full http(s) URL
            </p>
          )}
          {row.env_override && (
            <p className="text-xs text-amber-500">
              An env var pins this integration — the toggle here won't
              move it.
            </p>
          )}
          {row.enabled && (
            <div className="space-y-1.5">
              {row.reachable ? (
                row.models.length > 0 ? (
                  <>
                    <p className="text-xs text-muted-foreground">
                      {row.models.length} model
                      {row.models.length === 1 ? "" : "s"} — pick them in
                      the chat composer:
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {row.models.map((m) => (
                        <Badge
                          key={m.name}
                          variant="secondary"
                          className="font-mono text-micro"
                          title={
                            m.context_length
                              ? `context limit ${m.context_length.toLocaleString()} tokens`
                              : undefined
                          }
                        >
                          {m.name}
                          {m.context_length
                            ? ` · ${Math.round(m.context_length / 1024)}k ctx`
                            : ""}
                        </Badge>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Reachable, but no models installed yet.
                  </p>
                )
              ) : (
                <p className="text-xs text-amber-500">
                  Can't reach it{row.error ? ` (${row.error})` : ""} —{" "}
                  {INTEGRATION_HINTS[row.id] ?? "check the URL"}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function IntegrationsSection() {
  const [rows, setRows] = useState<IntegrationStatus[] | null>(null)

  useEffect(() => {
    api
      .integrations()
      .then((r) => setRows(r.integrations))
      .catch(() => setRows([]))
  }, [])

  return (
    <div className="space-y-6">
      <section>
        <div className="mb-1 flex items-center gap-2">
          <h3 className="text-sm font-medium">Integrations</h3>
        </div>
        <p className="text-xs text-muted-foreground">
          External services this workspace talks to.
        </p>
      </section>

      <section>
        <h4 className="mb-2 text-xs font-medium text-muted-foreground">
          Local models — free, run on your own hardware
        </h4>
        {rows === null ? (
          <div className="flex items-center gap-2 rounded-lg border border-border px-4 py-6 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            probing services…
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-10 text-muted-foreground">
            <Puzzle className="h-5 w-5" />
            <div className="text-sm">Nothing to connect yet</div>
          </div>
        ) : (
          <div className="space-y-3">
            {rows.map((row) => (
              <IntegrationCard
                key={row.id}
                row={row}
                onChanged={(next) =>
                  setRows((rs) =>
                    (rs ?? []).map((r) => (r.id === next.id ? next : r))
                  )
                }
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function NotificationsSection() {
  return (
    <div className="flex h-full flex-col gap-4">
      <section className="flex items-start justify-between gap-3">
        <div>
          <h3 className="mb-1 text-sm font-medium">Notifications</h3>
          <p className="text-xs text-muted-foreground">
            Run results, agent notices, and file events land here.
          </p>
        </div>
        <NotificationsHeaderAction />
      </section>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border">
        <NotificationsPanel />
      </div>
    </div>
  )
}

function Placeholder({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
      {label} — coming soon
    </div>
  )
}

export function SettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [section, setSection] = useState<Section>("appearance")
  const targetSection = useUi((s) => s.settingsSection)
  // the store picks which section opens (gear = last-viewed, account
  // icon = "account"); syncing on open keeps local nav snappy after
  useEffect(() => {
    if (open) setSection(targetSection)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const nav = NAV
  const shown = !nav.some((n) => n.id === section) ? "appearance" : section

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-7xl gap-0 overflow-hidden p-0 sm:max-w-7xl">
        <DialogTitle className="sr-only">Settings</DialogTitle>
        <div className="flex h-[82vh]">
          <nav className="w-52 shrink-0 border-r border-border bg-card p-2">
            <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">Settings</div>
            {nav.map(({ id, icon: Icon, label }) => (
              <button
                key={id}
                onClick={() => {
                  setSection(id)
                  // last-viewed section becomes the gear's default
                  useUi.setState({ settingsSection: id })
                }}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                  section === id && "bg-accent text-foreground"
                )}
              >
                <Icon className="h-4 w-4" />
                <span className="flex-1 text-left">{label}</span>
                {id === "notifications" && <NotificationBadge />}
              </button>
            ))}
          </nav>
          <div className="flex-1 overflow-auto p-6">
            {shown === "appearance" ? (
              <AppearanceSection />
            ) : shown === "account" ? (
              <AccountSection />
            ) : shown === "storage" ? (
              <StorageSection />
            ) : shown === "integrations" ? (
              <IntegrationsSection />
            ) : shown === "remote" ? (
              <RemoteSection />
            ) : shown === "tutorials" ? (
              <TutorialsSection />
            ) : shown === "notifications" ? (
              <NotificationsSection />
            ) : (
              <Placeholder label={NAV.find((n) => n.id === shown)?.label ?? ""} />
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
