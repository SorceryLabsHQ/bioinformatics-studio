/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import Avatar from "boring-avatars"

/* Default avatar style — MUST match sorcery-labs `lib/avatar.ts` so a
 * local/enterprise user gets the same beam face they'd have gotten had
 * the account been created on Labs. Same package, variant, palette. */
export const AVATAR_VARIANT = "beam" as const
export const AVATAR_COLORS = ["#00686c", "#32c2b9", "#edecb3", "#fad928", "#ff9915"]
export const AVATAR_SIZE = 96

/** Seeded beam avatar — deterministic per name, identical output to
 *  Labs for the same seed. */
export function BeamAvatar({ name, size = AVATAR_SIZE }: { name: string; size?: number }) {
  return createElement(Avatar, {
    name,
    size,
    variant: AVATAR_VARIANT,
    colors: AVATAR_COLORS,
  })
}

/** SVG markup for a seed — used when pushing a regenerated avatar to
 *  Labs (Firestore/Storage keep the canonical image). */
export function avatarSvg(seed: string, size = AVATAR_SIZE): string {
  return renderToStaticMarkup(createElement(BeamAvatar, { name: seed, size }))
}

/** Agents get a beam face in a warm palette — the user faces stay
 *  teal, so an agent never reads as a person even though both share
 *  the beam variant. */
export const AGENT_AVATAR_COLORS = ["#745e50", "#ff948b", "#fdaf8a", "#fcd487", "#f79585"]
export function AgentAvatar({ name, size = AVATAR_SIZE }: { name: string; size?: number }) {
  return createElement(Avatar, {
    name,
    size,
    variant: "beam",
    colors: AGENT_AVATAR_COLORS,
  })
}

/** Hub packages get the pixel variant — a generated identity for packs
 *  with no stored icon, and the same style the icon picker offers.
 *  Seed is the pack id/name so the fallback is deterministic. */
export const PACK_ICON_VARIANT = "pixel" as const

/** Fallback-avatar seed for a pack — the BARE name, so a draft
 *  ('mypack'), its published repo ('owner/mypack'), and an install
 *  record ('local:mypack' / 'owner/mypack') all hash to the same
 *  generated avatar instead of three different ones. */
export function packAvatarSeed(id: string): string {
  return id.replace(/^local:/, "").split("/").pop() || id
}

export function PackAvatar({ name, size = AVATAR_SIZE }: { name: string; size?: number }) {
  return createElement(Avatar, {
    name,
    size,
    variant: PACK_ICON_VARIANT,
    colors: AVATAR_COLORS,
  })
}

export type PackIconVariant =
  | "marble" | "beam" | "pixel" | "sunset" | "ring" | "bauhaus"

/** SVG markup for an arbitrary variant/seed — the icon picker uploads
 *  the selected render as the pack's icon.svg. */
export function avatarSvgVariant(
  seed: string,
  variant: PackIconVariant,
  size = AVATAR_SIZE,
): string {
  return renderToStaticMarkup(
    createElement(Avatar, { name: seed, size, variant, colors: AVATAR_COLORS }))
}
