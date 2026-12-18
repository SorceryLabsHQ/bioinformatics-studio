/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Focus the chat composer from anywhere (Ctrl+L copy-to-chat, the
 * notebook/canvas "add to chat" actions). The chat panel may still be
 * expanding or mounting its editor when the call lands, so focus is
 * retried briefly instead of dispatched once and lost. */

export const CHAT_COMPOSER_SELECTOR = "[data-chat-composer]"

export function requestChatFocus(): void {
  let tries = 0
  const attempt = () => {
    const el = document.querySelector<HTMLElement>(CHAT_COMPOSER_SELECTOR)
    if (el) {
      el.focus()
      // caret to the end — staged context tokens sit above where the
      // user will type (ProseMirror restores its selection on focus)
      if (el instanceof HTMLTextAreaElement)
        el.setSelectionRange(el.value.length, el.value.length)
      return
    }
    if (++tries < 8) setTimeout(attempt, 40)
  }
  attempt()
}
