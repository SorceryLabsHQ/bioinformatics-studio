/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState } from "react"
import { BeamAvatar } from "@/lib/avatar"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { cn } from "@/lib/utils"
import { api, apiBase, authToken } from "@/lib/api"
import { firebaseIdToken } from "@/lib/firebase"

/* One profile fetch shared by every avatar instance — avatar_url
 * (uploaded image) wins over avatar_seed/username → beam avatar. Only
 * successes are cached: a failed fetch must not poison the session
 * (a transient error would otherwise hide the avatar until reload). */
let profileSeed: Promise<{ seed: string | null; url: string | null }> | null = null
function remoteSeed(): Promise<{ seed: string | null; url: string | null }> {
  profileSeed ??= api
    .profile()
    .then(async (p) => {
      /* Firebase-linked users keep their photo on the Labs doc until a
       * Studio-side upload lands — same avatar Settings renders */
      let url = p.avatar_url
      if (!url) {
        const t = await firebaseIdToken().catch(() => null)
        const labs = t
          ? await api.labsProfile(t).catch(() => null)
          : null
        url = (labs?.doc?.photoURL as string | null | undefined) ?? null
      }
      return { seed: p.avatar_seed ?? p.username ?? null, url }
    })
    .catch(() => {
      profileSeed = null
      return { seed: null, url: null }
    })
  return profileSeed
}

/** invalidate the shared profile-seed cache and poke mounted avatars —
 *  after a settings PUT every instance re-fetches without a reload */
export function refreshProfileSeed() {
  profileSeed = null
  window.dispatchEvent(new Event("sorcery-avatar-refresh"))
}

export function UserAvatar({ className }: { className?: string }) {
  const [seed, setSeed] = useState<string | null>(null)
  const [img, setImg] = useState<string | null>(null)
  const imgRef = useRef<string | null>(null)
  imgRef.current = img
  useEffect(() => {
    let live = true
    const pull = () =>
      void remoteSeed().then(({ seed: s, url }) => {
        if (!live) return
        if (s) setSeed(s)
        if (url) {
          /* uploaded image — <img> can't send the Bearer header, so
           * fetch→blob→objectURL carries auth through */
          void fetch(url.startsWith("/") ? `${apiBase()}${url}` : url, {
            headers: { authorization: `Bearer ${authToken.get() ?? ""}` },
          })
            .then((r) => (r.ok ? r.blob() : null))
            .then((b) => {
              if (!live || !b) return
              setImg((old) => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(b) })
            })
            .catch(() => {})
        } else {
          setImg(null)
        }
      })
    pull()
    window.addEventListener("sorcery-avatar-refresh", pull)
    return () => {
      live = false
      window.removeEventListener("sorcery-avatar-refresh", pull)
      if (imgRef.current) URL.revokeObjectURL(imgRef.current)
    }
  }, [])
  if (img)
    return (
      <Avatar className={cn("h-8 w-8", className)}>
        <AvatarFallback className="bg-transparent p-0">
          <img src={img} alt="avatar" className="h-full w-full rounded-full object-cover" />
        </AvatarFallback>
      </Avatar>
    )
  return (
    <Avatar className={cn("h-8 w-8", className)}>
      {/* [&>svg] lets the fixed-size beam SVG scale to any chip size;
          no seed yet → the default muted fallback circle */}
      <AvatarFallback
        className={cn(seed && "bg-transparent p-0 [&>svg]:h-full [&>svg]:w-full")}
      >
        {seed ? <BeamAvatar name={seed} /> : null}
      </AvatarFallback>
    </Avatar>
  )
}
