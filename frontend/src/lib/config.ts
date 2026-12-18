/* Central client config — the few values the UI needs baked at build
 * time. Everything the backend can tell us at runtime (auth mode,
 * labs_url, relay) comes from /api/auth/mode + the login/pair flows;
 * these constants are fallbacks and build-time switches only.
 *
 * Per-mode values live in .env.development / .env.production at the
 * frontend root — VITE_* is baked into the bundle, so only put public
 * values there (Firebase client config is public by design). */

/** Sorcery Labs base — where account creation lives. The backend's
 * /api/auth/mode and 403 signup_url responses win at runtime; this is
 * the fallback when they don't say. */
export const LABS_URL =
  (import.meta.env.VITE_LABS_URL as string | undefined)?.replace(
    /\/+$/,
    ""
  ) ?? "https://www.sorcery-labs.com"

/** Public docs site — the help menu's Documentation link. Mirrors
 * sorcery-labs' siteConfig.docsUrl default. */
export const DOCS_URL =
  (import.meta.env.VITE_DOCS_URL as string | undefined)?.replace(
    /\/+$/,
    ""
  ) ?? "https://docs.sorcery-studio.com"

/** Human contact for the help menu's feature-request / reach-out
 * forms — same mailbox sorcery-labs publishes as Contact. */
export const SUPPORT_EMAIL =
  (import.meta.env.VITE_SUPPORT_EMAIL as string | undefined) ??
  "hello@sorcery-labs.com"

/** Schema document URIs (Monaco language service identifiers — an
 * identity, not a fetched resource). */
export const SCHEMA_BASE =
  (import.meta.env.VITE_SCHEMA_BASE as string | undefined)?.replace(
    /\/+$/,
    ""
  ) ?? "https://sorcery.studio/schemas"
