/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { CheckCircle2, Info, XCircle } from "lucide-react"
import type { HubInstallResult } from "@/lib/api"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

/* Post-install report — per-node validation outcome. Note that package
 * install.sh scripts never execute on the Sorcery host by design; a
 * pack's `environment:` block is what drives provisioning. */

export function InstallResultDialog({
  result,
  onClose,
}: {
  result: HubInstallResult
  onClose: () => void
}) {
  const failed = result.report.nodes.filter((n) => !n.ok)
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {failed.length === 0 ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            ) : (
              <XCircle className="h-4 w-4 text-destructive" />
            )}
            Installed {result.pack}
            {result.version && (
              <Badge variant="secondary">v{result.version}</Badge>
            )}
          </DialogTitle>
          <DialogDescription>
            {result.installed} node{result.installed === 1 ? "" : "s"} added to
            your node palette
            {result.skipped.length > 0 &&
              ` — ${result.skipped.length} skipped`}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-72 overflow-y-auto">
          <ul className="flex flex-col gap-1.5">
            {result.report.nodes.map((n) => (
              <li
                key={n.node_id}
                className="rounded-md border border-border px-2.5 py-1.5 text-xs"
              >
                <div className="flex items-center gap-2">
                  {n.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />
                  )}
                  <span className="font-medium">{n.title || n.node_id}</span>
                  <span className="ml-auto font-mono text-[0.65rem] text-muted-foreground">
                    {n.function_name}
                  </span>
                </div>
                {n.issues.length > 0 && (
                  <ul className="mt-1 pl-6 text-[0.65rem] text-destructive">
                    {n.issues.map((i, idx) => (
                      <li key={idx}>
                        {i.code}: {i.message}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>

        <p className="flex items-start gap-1.5 rounded-md bg-muted/50 px-2.5 py-2 text-[0.65rem] text-muted-foreground">
          <Info className="mt-px h-3 w-3 shrink-0" />
          {result.environment?.status === "script" ? (
            <span>
              install.sh ran as a tracked job
              {result.environment.id
                ? ` — ${result.environment.id} provisioned`
                : " — no ENV_NAME found to pin an interpreter"}
              {result.environment.python && (
                <>
                  {" "}
                  and python nodes pinned to{" "}
                  <code className="break-all font-mono">
                    {result.environment.python}
                  </code>
                </>
              )}
            </span>
          ) : result.environment ? (
            <span>
              Environment{" "}
              <code className="font-mono">{result.environment.id}</code>{" "}
              {result.environment.status === "created"
                ? "was created and provisioned"
                : "already existed — deps verified"}
              {result.environment.python && (
                <>
                  {" "}
                  — python nodes pinned to{" "}
                  <code className="break-all font-mono">
                    {result.environment.python}
                  </code>
                </>
              )}
            </span>
          ) : result.nodes_only ? (
            "Environment setup skipped (nodes-only install) — nodes run on the system interpreter or their declared env."
          ) : (
            "No environment declared and no install.sh shipped — nodes run on the system interpreter."
          )}
        </p>

        <DialogFooter>
          <Button size="sm" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
