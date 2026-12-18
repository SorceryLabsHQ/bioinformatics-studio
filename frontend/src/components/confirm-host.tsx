/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { confirmBus, type ConfirmReq } from "@/lib/confirm"

/* Mounted once next to <Toaster /> in main.tsx — renders whichever
 * confirmDialog() request is currently pending. */
export function ConfirmHost() {
  const [req, setReq] = useState<ConfirmReq | null>(null)
  useEffect(() => {
    confirmBus.show = setReq
    return () => {
      confirmBus.show = null
    }
  }, [])
  const done = (v: boolean) => {
    setReq(null)
    req?.resolve(v)
  }
  return (
    <AlertDialog open={!!req} onOpenChange={(o) => !o && done(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{req?.title}</AlertDialogTitle>
          {req?.description && (
            <AlertDialogDescription>{req.description}</AlertDialogDescription>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>
            {req?.cancelText ?? "Cancel"}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={req?.destructive ? "destructive" : "default"}
            onClick={() => done(true)}
          >
            {req?.confirmText ?? "Continue"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
