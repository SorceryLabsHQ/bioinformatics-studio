/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* First-run welcome — the modal a new user sees before the tour
 * starts. AlertDialog (not Dialog) because it forces a choice:
 * Start Tour or Skip — there is no dismiss-by-outside-click. */

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { BLogoIcon } from "@/components/b-logo-icon"

export function TourWelcome({
  open,
  onStart,
  onSkip,
}: {
  open: boolean
  onStart: () => void
  onSkip: () => void
}) {
  return (
    <AlertDialog open={open}>
      <AlertDialogContent className="gap-0 overflow-hidden p-0 sm:max-w-md">
        <div className="border-border/60 flex flex-col items-center justify-center gap-2 border-b py-6">
          <BLogoIcon className="h-9 w-9" />
          <span className="font-serif text-lg tracking-tight">
            Sorcery Studio
          </span>
        </div>
        <div className="p-5">
          <AlertDialogHeader className="items-center text-center">
            <AlertDialogTitle className="text-base">
              Welcome to Sorcery Studio
            </AlertDialogTitle>
            <AlertDialogDescription>
              Take a one-minute tour of the workbench — files, nodes,
              the canvas, terminal, chat and agents. Replay it anytime
              from Settings → Tutorials.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="mt-4 flex flex-col gap-2">
            <Button onClick={onStart}>Take the tour</Button>
            <Button variant="ghost" onClick={onSkip}>
              Skip for now
            </Button>
          </div>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
