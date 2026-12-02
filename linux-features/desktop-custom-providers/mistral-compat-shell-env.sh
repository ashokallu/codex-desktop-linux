#!/bin/sh
# Source from shell startup before applying its usual SSL_CERT_FILE default.
# Preserve only the bundle that the Community launcher already selected.
codex_mistral_compat_shell_ca() {
  [ "$#" -eq 1 ] || return 2
  case "$1" in /*) ;; *) return 2 ;; esac
  if [ -n "${HOME-}" ] &&
     [ "${CODEX_MISTRAL_COMPAT_STATE-}" = "$HOME/.local/share/codex-desktop/mistral-compat/state" ] &&
     [ "${SSL_CERT_FILE-}" = "$CODEX_MISTRAL_COMPAT_STATE/ca-bundle.pem" ] &&
     [ -f "$SSL_CERT_FILE" ] && [ ! -L "$SSL_CERT_FILE" ] && [ -r "$SSL_CERT_FILE" ]; then
    export SSL_CERT_FILE
  else
    SSL_CERT_FILE="$1"
    export SSL_CERT_FILE
  fi
}
