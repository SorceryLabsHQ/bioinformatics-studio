/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState } from "react"
import {
  Boxes,
  Compass,
  PackageOpen,
  Wand2,
  WifiOff,
} from "lucide-react"
import { useHub, type HubTab } from "@/stores/hub"
import { useInstalls } from "@/stores/installs"
import { useAuth } from "@/stores/auth"
import { UserAvatar } from "@/components/user-avatar"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { BrowseTab } from "./browse-tab"
import { GenerateTab } from "./generate-tab"
import { InstalledTab } from "./installed-tab"
import { MyPackagesTab } from "./my-packages-tab"
import { HubAuthDialog } from "./auth-dialog"
import { InstallLogDialog } from "./install-log-dialog"

/* The Sorcery Hub page — registry browse / installed / my-packages.
 * Runs as a standalone page (?hub-window=1) opened in its own browser
 * tab from the rail item. Auth rides the app session; hub tokens live
 * only in the backend. */

const TABS: { id: HubTab; label: string; icon: typeof Compass }[] = [
  { id: "browse", label: "Browse", icon: Compass },
  { id: "installed", label: "Installed", icon: Boxes },
  { id: "mine", label: "My Packages", icon: PackageOpen },
  { id: "generate", label: "Generate", icon: Wand2 },
]

export function HubWindow() {
  const status = useHub((s) => s.status)
  const refreshStatus = useHub((s) => s.refreshStatus)
  const refreshInstalled = useHub((s) => s.refreshInstalled)
  const user = useAuth((s) => s.user)
  const [tab, setTab] = useState<HubTab>("browse")
  const [authOpen, setAuthOpen] = useState(false)
  /* the hub page is standalone — no AppLayout/InstallIndicator — so the
   * install log dialog mounts here for "Show logs" buttons to reach */
  const openTask = useInstalls((s) => s.items.find((t) => t.open))

  useEffect(() => {
    document.title = "Sorcery Hub"
    useInstalls.getState().bind()
    void refreshStatus()
    void refreshInstalled()
  }, [refreshStatus, refreshInstalled])

  const offline = status !== null && !status.reachable
  /* sorcery://install?pkg=<owner/name> lands here as ?pack= — browse
   * opens the pack detail directly instead of the search list */
  const packParam = useRef(
    new URLSearchParams(window.location.search).get("pack"),
  ).current

  return (
    <div className="flex h-screen flex-col bg-background">
      {/* ── single top bar, Bio-style: bordered tab buttons on the
       * left, branding centered, account/status on the right ── */}
      <div className="relative flex h-11 shrink-0 items-center gap-3 border-b border-border px-3">
        <div className="absolute left-1/2 flex -translate-x-1/2 items-center gap-2">
          <span className="font-serif text-[18px] leading-none tracking-tight">
            Sorcery Hub
          </span>
          {status?.service?.version && (
            <span className="font-mono text-[0.65rem] text-muted-foreground">
              v{status.service.version}
            </span>
          )}
        </div>
        {/* the Studio session is the identity here — hub sign-in lives
         *  in the dialog publish flows trigger on demand */}
        <div className="ml-auto flex items-center gap-2 [-webkit-app-region:no-drag]">
          <UserAvatar className="h-6 w-6" />
          <span className="text-xs text-muted-foreground">
            {user?.username}
          </span>
        </div>
      </div>

      {/* ── offline banner ── */}
      {offline && (
        <div
          className="flex items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-400"
          role="alert"
        >
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          The Sorcery Hub registry isn't reachable — browse and publishing
          are unavailable. Installed packages still work.
        </div>
      )}

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as HubTab)}
        className="mx-auto min-h-0 w-full max-w-screen-2xl flex-1 bg-content px-6"
      >
        <TabsList className="mt-2">
          {TABS.map((t) => (
            <TabsTrigger
              key={t.id}
              value={t.id}
              className="gap-1.5 px-2.5 text-xs"
            >
              <t.icon className="h-3.5 w-3.5" />
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="browse" className="min-h-0">
          <BrowseTab
            onNeedAuth={() => setAuthOpen(true)}
            initialPack={packParam}
          />
        </TabsContent>
        <TabsContent value="installed" className="min-h-0">
          <InstalledTab />
        </TabsContent>
        <TabsContent value="mine" className="min-h-0">
          <MyPackagesTab onNeedAuth={() => setAuthOpen(true)} />
        </TabsContent>
        <TabsContent value="generate" className="min-h-0">
          <GenerateTab />
        </TabsContent>
      </Tabs>

      <HubAuthDialog open={authOpen} onOpenChange={setAuthOpen} />
      {openTask && <InstallLogDialog task={openTask} />}
    </div>
  )
}
