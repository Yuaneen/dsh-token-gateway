#!/usr/bin/env sh
# Thin wrapper: the logic lives in dev-link.mjs so both shells behave the same.
set -eu
exec node "$(dirname "$0")/dev-link.mjs" "$@"