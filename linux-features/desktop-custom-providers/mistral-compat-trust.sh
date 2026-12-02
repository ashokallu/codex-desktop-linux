#!/bin/sh
# Source from the user's Community launcher. Keep the existing CA roots and
# add the loopback bridge's self-signed, non-CA server certificate.
setup_codex_mistral_compat_trust() {
  codex_mistral_state="${CODEX_MISTRAL_COMPAT_STATE:?}"
  codex_mistral_bundle="$codex_mistral_state/ca-bundle.pem"
  if [ "${SSL_CERT_FILE-}" = "$codex_mistral_bundle" ] && [ -r "$codex_mistral_bundle" ]; then
    return 0
  fi
  codex_mistral_base="${SSL_CERT_FILE:-/etc/ssl/certs/ca-certificates.crt}"
  [ -r "$codex_mistral_base" ] && [ -r "$codex_mistral_state/cert.pem" ] || return 1
  codex_mistral_tmp="$(umask 077; mktemp "$codex_mistral_state/ca-bundle.XXXXXXXX")" || return 1
  if { cat "$codex_mistral_base" && printf '\n' && cat "$codex_mistral_state/cert.pem"; } > "$codex_mistral_tmp" && chmod 600 "$codex_mistral_tmp" && mv -f "$codex_mistral_tmp" "$codex_mistral_bundle"; then
    SSL_CERT_FILE="$codex_mistral_bundle"
    export SSL_CERT_FILE
    return 0
  fi
  rm -f "$codex_mistral_tmp"
  return 1
}
setup_codex_mistral_compat_trust
