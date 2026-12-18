/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useRef, useState } from "react"
import Avatar from "boring-avatars"
import { Dices, Image as ImageIcon, Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { AVATAR_COLORS, avatarSvgVariant, type PackIconVariant } from "@/lib/avatar"

/* package icons stay in the pack-avatar family — pixel and ring read
 * as "generated identity" — the beam faces stay reserved
 * for people and agents */
const VARIANTS: PackIconVariant[] = ["pixel", "ring"]
const SEEDS_PER_VARIANT = 3

/* Package icon picker — pick a generated boring-avatar (same palette
 * as user/agent avatars, seeded by the pack name so the default is
 * stable) or upload a custom image. The dialog is storage-agnostic:
 * callers wire onPick/onUpload to their own icon endpoint — cloud
 * packs PUT files/icon.svg on the registry, local drafts PUT
 * icon_b64 on the draft store. Nothing here touches Firebase —
 * pack icons live in the hub repo, not Firestore/Storage. */
export function IconPickerDialog({
  open,
  onOpenChange,
  seed,
  busy = false,
  onPick,
  onUpload,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  /** base seed — the pack name/id; deterministic default identity */
  seed: string
  busy?: boolean
  /** generated avatar chosen — caller persists the SVG */
  onPick: (svg: string) => void | Promise<void>
  /** custom image chosen — caller persists the file */
  onUpload: (file: File) => void | Promise<void>
}) {
  const [nonce, setNonce] = useState(0)
  const fileRef = useRef<HTMLInputElement>(null)
  const base = seed || "pack"
  /* one seed column per slot — the pack name itself leads, shuffling
   * walks the seed space so every tile changes */
  const seeds = Array.from(
    { length: SEEDS_PER_VARIANT },
    (_, i) => (nonce + i === 0 ? base : `${base}-${nonce + i}`),
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Package icon</DialogTitle>
        </DialogHeader>

        <div className="grid grid-cols-3 gap-2.5">
          {VARIANTS.map((variant) =>
            seeds.map((s, i) => (
              <button
                key={`${variant}-${s}`}
                disabled={busy}
                onClick={() => void onPick(avatarSvgVariant(s, variant))}
                className="flex flex-col items-center gap-1.5 rounded-lg border border-border/60 p-3 transition-colors hover:border-primary/60 hover:bg-accent/40 disabled:opacity-50"
              >
                <Avatar
                  name={s}
                  size={56}
                  variant={variant}
                  colors={AVATAR_COLORS}
                />
                <span className="text-[0.65rem] text-muted-foreground">
                  {variant} {i + 1}
                </span>
              </button>
            )),
          )}
        </div>

        <div className="flex items-center justify-between pt-1">
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5 text-xs"
            disabled={busy}
            onClick={() => setNonce((n) => n + SEEDS_PER_VARIANT)}
            title="New generated set"
          >
            <Dices className="h-3.5 w-3.5" />
            Shuffle
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5 text-xs"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ImageIcon className="h-3.5 w-3.5" />
            )}
            Upload image
          </Button>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void onUpload(f)
            e.target.value = ""
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
