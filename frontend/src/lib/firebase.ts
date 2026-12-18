import { getApps, initializeApp, type FirebaseApp } from "firebase/app"
import {
  connectAuthEmulator,
  getAuth,
  GithubAuthProvider,
  GoogleAuthProvider,
  signInAnonymously,
  signInWithPopup,
  type Auth,
} from "firebase/auth"

/* Sorcery account sign-in — same Firebase project as Sorcery Labs, so
 * one identity spans Labs / Studio / Bio Bot. The config here is the
 * public client config (safe to ship in the binary — security comes
 * from verified ID tokens, not hidden keys). The backend verifies the
 * token signature against Google's public certs; no secret crosses the
 * wire or lives in the app.
 *
 * VITE_FIREBASE_* is baked at build time; when unset the login page
 * simply doesn't render the Sorcery sign-in surface. */

const cfg = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
  appId: import.meta.env.VITE_FIREBASE_APP_ID as string | undefined,
}

export const firebaseReady = Boolean(cfg.apiKey && cfg.projectId && cfg.appId)

let _app: FirebaseApp | null = null
let _auth: Auth | null = null

function auth(): Auth {
  if (!_auth) {
    _app = getApps().length ? getApps()[0] : initializeApp(cfg)
    _auth = getAuth(_app)
    const emu = import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST as
      | string
      | undefined
    if (emu) connectAuthEmulator(_auth, `http://${emu}`, { disableWarnings: true })
  }
  return _auth
}

async function idToken(): Promise<string> {
  const u = auth().currentUser
  if (!u) throw new Error("firebase sign-in produced no user")
  return u.getIdToken()
}

function deadCredential(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code
  return (
    code === "auth/user-token-expired" ||
    code === "auth/invalid-refresh-token" ||
    code === "auth/invalid-user-token" ||
    code === "auth/user-disabled"
  )
}

async function clearDeadCredential(a: Auth, e: unknown): Promise<boolean> {
  if (!deadCredential(e)) return false
  try {
    await a.signOut()
  } catch {}
  return true
}

/* Provider-only sign-in — no email/password surface. Google works on
 * the auth emulator's popup simulation; GitHub lights up once
 * its OAuth app is configured in the Firebase console (the
 * emulator simulates it too). */
export type FirebaseProvider = "google" | "github"

const providers = {
  google: () => {
    const p = new GoogleAuthProvider()
    /* Account chooser only — keeps existing Google sessions so the user
     * picks among already-signed-in accounts without re-entering a
     * password. Do not wipe accounts.google.com cookies; that would
     * force a full password login. */
    p.setCustomParameters({ prompt: "select_account" })
    return p
  },
  github: () => new GithubAuthProvider(),
} as const

export async function signInWithProvider(
  p: FirebaseProvider
): Promise<string> {
  await signInWithPopup(auth(), providers[p]())
  return idToken()
}

/* Passwordless guest sign-in — Firebase anonymous auth mints a real
 * (anonymous) uid + id_token with zero user interaction. The backend
 * accepts it only on the desktop edition's /api/auth/guest, where it
 * becomes that guest's own local account. Throws when the anonymous
 * provider isn't enabled — callers fall back to the shared guest.
 *
 * signInAnonymously() ALWAYS mints a fresh uid — it never returns the
 * persisted anonymous user — so reuse currentUser when it's already
 * anonymous, or every click (and every logout→login) becomes a new
 * identity with a new empty account. */
export async function signInAnonymous(): Promise<string> {
  const a = auth()
  try {
    await a.authStateReady()
  } catch {}
  const u = a.currentUser
  if (u?.isAnonymous) return u.getIdToken()
  await signInAnonymously(a)
  return idToken()
}

/** Clear the Firebase Auth session (IndexedDB). Studio logout must call
 *  this or the previous Firebase user stays restored. Google account
 *  cookies stay so the next sign-in can show the account picker. */
export async function signOutFirebase(): Promise<void> {
  if (!firebaseReady) return
  try {
    await auth().signOut()
  } catch {}
}

/* Fresh ID token for the live Firebase session — null when the app
 * isn't Firebase-configured or this session isn't a Sorcery sign-in
 * (local account / signed out). Used to authorize Labs-side writes:
 * the backend re-verifies it and matches sub to the linked uid. */
export async function firebaseIdToken(): Promise<string | null> {
  if (!firebaseReady) return null
  const a = auth()
  /* currentUser is null until the persisted session restores from
   * IndexedDB — callers run on mount, so without this every post-
   * reload Labs call would report a dead session that isn't */
  try {
    await a.authStateReady()
  } catch (e) {
    if (await clearDeadCredential(a, e)) return null
    throw e
  }
  const u = a.currentUser
  if (!u) return null
  try {
    return await u.getIdToken()
  } catch (e) {
    await clearDeadCredential(a, e)
    return null
  }
}

/* A Firebase sign-in can mint an AUTH user that has no Sorcery Labs
 * account (accounts are created on Labs — Firestore is canonical).
 * When the backend refuses the login with labs_account_required, the
 * orphan auth user must go too: leaving it would make Labs' email
 * signup fail with "email-already-in-use" for that same address. */
export async function discardFirebaseUser(): Promise<void> {
  try {
    await auth().currentUser?.delete()
  } catch {
    /* deletion can need a fresher login — signing out still clears
     * the local auth state; the orphan is harmless on Labs' side */
  }
  try {
    await auth().signOut()
  } catch {}
}
