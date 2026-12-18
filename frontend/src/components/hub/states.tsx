/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { AlertCircle, PackageSearch, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"

export function HubLoading({ label = "Loading…" }: { label?: string }) {
  return (
    <div
      className="flex h-32 items-center justify-center gap-2 text-xs text-muted-foreground"
      role="status"
      aria-label={label}
    >
      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
      {label}
    </div>
  )
}

export function HubError({
  message,
  onRetry,
}: {
  message: string
  onRetry?: () => void
}) {
  return (
    <div
      className="flex h-32 flex-col items-center justify-center gap-2 text-xs"
      role="alert"
    >
      <div className="flex items-center gap-2 text-destructive">
        <AlertCircle className="h-3.5 w-3.5" />
        {message}
      </div>
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  )
}

export function HubEmpty({
  title,
  hint,
  action,
}: {
  title: string
  hint?: string
  action?: React.ReactNode
}) {
  return (
    <div className="flex h-32 flex-col items-center justify-center gap-1.5 text-xs text-muted-foreground">
      <PackageSearch className="h-4 w-4" />
      <span className="font-medium text-foreground/80">{title}</span>
      {hint && <span>{hint}</span>}
      {action}
    </div>
  )
}
