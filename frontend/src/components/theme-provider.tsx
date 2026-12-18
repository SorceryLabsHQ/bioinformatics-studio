/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { createContext, useContext, useEffect, useState } from "react"
import { api } from "@/lib/api"
import { THEME_SYNC_EVENT } from "@/lib/appearance"

type Theme = "dark" | "light" | "system"

type ThemeProviderProps = {
  children: React.ReactNode
  defaultTheme?: Theme
  storageKey?: string
}

type ThemeProviderState = {
  theme: Theme
  setTheme: (theme: Theme) => void
}

const initialState: ThemeProviderState = {
  theme: "system",
  setTheme: () => null,
}

const ThemeProviderContext = createContext<ThemeProviderState>(initialState)

export function ThemeProvider({
  children,
  defaultTheme = "system",
  storageKey = "sorcery-theme",
  ...props
}: ThemeProviderProps) {
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem(storageKey) as Theme) || defaultTheme
  )

  useEffect(() => {
    const root = window.document.documentElement

    root.classList.remove("light", "dark")

    const resolved =
      theme === "system"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : theme

    root.classList.add(resolved)

    const favicon = window.document.getElementById(
      "app-favicon"
    ) as HTMLLinkElement | null
    if (favicon)
      favicon.href =
        resolved === "dark" ? "/b_icon_dark.svg" : "/b_icon_light.svg"

    // Electron: mirror the app theme into nativeTheme so the titlebar
    // and window chrome follow it (incl. 'system' → macOS appearance)
    ;(window as unknown as {
      sorceryDesktop?: { setTheme?: (t: Theme) => void }
    }).sorceryDesktop?.setTheme?.(theme)
  }, [theme])

  /* Cross-window theme sync: another window's localStorage write fires
   * `storage` here; a backend-pushed change (other machine, or a window
   * that missed the write) arrives as the CustomEvent the ws handler
   * dispatches. Both funnel into setTheme state. */
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === storageKey && e.newValue)
        setTheme(e.newValue as Theme)
    }
    const onSync = (e: Event) => {
      setTheme((e as CustomEvent<Theme>).detail)
    }
    window.addEventListener("storage", onStorage)
    window.addEventListener(THEME_SYNC_EVENT, onSync)
    return () => {
      window.removeEventListener("storage", onStorage)
      window.removeEventListener(THEME_SYNC_EVENT, onSync)
    }
  }, [storageKey])

  const value = {
    theme,
    setTheme: (theme: Theme) => {
      localStorage.setItem(storageKey, theme)
      setTheme(theme)
      api.setSetting("appearance.theme", theme).catch(() => {})
    },
  }

  return (
    <ThemeProviderContext.Provider {...props} value={value}>
      {children}
    </ThemeProviderContext.Provider>
  )
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext)

  if (context === undefined)
    throw new Error("useTheme must be used within a ThemeProvider")

  return context
}
