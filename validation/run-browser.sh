#!/bin/sh
set -eu
export PW_CORE="${PW_CORE:-$HOME/.npm/_npx/c61c9351a0dbcfa7/node_modules/playwright-core}"
export CHROME_BIN="${CHROME_BIN:-$HOME/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell}"
exec node "$(dirname "$0")/browser.mjs" "$@"
