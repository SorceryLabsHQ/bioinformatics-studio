import { BeamAvatar } from "@/lib/avatar"
import { LABS_URL } from "@/lib/config"
import { useAuth } from "@/stores/auth"
import { cn } from "@/lib/utils"

/* Owner name + Labs avatar on a package card/header — the avatar is
 * the registry's synced photoURL when it exists, else the seeded beam
 * face every Labs account starts with. Clicking opens the owner's
 * public hub profile on Sorcery Labs (/hub/<username>) in a browser —
 * stopPropagation so it doesn't also open the package underneath. */
export function OwnerLink({
  owner,
  avatarUrl,
  className,
}: {
  owner: string
  avatarUrl?: string
  className?: string
}) {
  const labsUrl = useAuth((s) => s.labsUrl)
  return (
    <a
      href={`${labsUrl ?? LABS_URL}/hub/${encodeURIComponent(owner)}`}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      title={`View ${owner} on Sorcery`}
      className={cn(
        "inline-flex min-w-0 shrink-0 items-center gap-1 rounded-sm text-muted-foreground transition-colors hover:text-foreground",
        className,
      )}
    >
      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-full">
        {avatarUrl ? (
          <img
            src={avatarUrl}
            alt=""
            className="h-full w-full object-cover"
          />
        ) : (
          <BeamAvatar name={owner} size={14} />
        )}
      </span>
      <span className="truncate hover:underline">{owner}</span>
    </a>
  )
}
