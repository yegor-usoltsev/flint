#!/usr/bin/env bash
# Checks that neither the editor nor the command palette takes the keyboard from an opening media viewer.
# Needs `bun run demo` data and an agent-browser session signed in as alice.
set -euo pipefail

image='.tiptap img[alt="Command menu"]'

agent-browser open "http://${PUBLIC_HOST:-localhost}:4700/acme/wiki/getting-started"
agent-browser wait "$image"
agent-browser scrollintoview "$image"
agent-browser click "$image"
agent-browser wait '.pswp--ui-visible'
agent-browser eval 'document.querySelector(".tiptap").focus(); if (!document.activeElement.closest("[role=dialog]")) throw Error("Editor reclaimed focus")'
agent-browser press Control+k
agent-browser eval 'if (document.querySelectorAll("[role=dialog]").length !== 1) throw Error("Shortcut escaped the viewer")'
agent-browser press Escape
