#!/bin/sh
# Generate the installed app-server protocol in scratch space for inspection.
set -eu
output=$(mktemp -d "${TMPDIR:-/tmp}/rex-pack-codex-schema.XXXXXXXX")
"${CODEX_BIN:-codex}" --version >&2
"${CODEX_BIN:-codex}" app-server generate-ts --experimental --out "$output"
printf '%s\n' "$output"
