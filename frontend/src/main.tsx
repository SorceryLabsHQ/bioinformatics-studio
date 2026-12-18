/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ThemeProvider } from '@/components/theme-provider'
import { Toaster } from '@/components/ui/sonner'
import { ConfirmHost } from '@/components/confirm-host'
import { applyStoredAppearance } from '@/lib/appearance'
import { initPostHog } from '@/lib/posthog'

applyStoredAppearance()
initPostHog()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* light default; user override persists to localStorage */}
    <ThemeProvider defaultTheme="light" storageKey="sorcery-theme">
      <App />
      <Toaster />
      <ConfirmHost />
    </ThemeProvider>
  </StrictMode>,
)
