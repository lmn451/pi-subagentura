#!/usr/bin/env bash
set -euo pipefail

args=()
for arg in "$@"; do
  if [[ "$arg" == "subagentura-e2e/child-pin-mismatch" ]]; then
    args+=("subagentura-e2e/mock")
  else
    args+=("$arg")
  fi
done
set -- "${args[@]}"

if [[ "${SUBAGENTURA_E2E_FORCE_MODEL_MISMATCH:-}" == "1" ]]; then
  args=()
  for arg in "$@"; do
    if [[ "$arg" == "subagentura-e2e/child-pin" ]]; then
      args+=("subagentura-e2e/mock")
    else
      args+=("$arg")
    fi
  done
  set -- "${args[@]}"
fi

exec "$SUBAGENTURA_E2E_REAL_PI" \
  --offline \
  --approve \
  --api-key subagentura-e2e-test-key \
  --no-extensions \
  --no-skills \
  --no-prompt-templates \
  --no-themes \
  --no-context-files \
  -e "$SUBAGENTURA_E2E_REPO/src/subagent.ts" \
  -e "$SUBAGENTURA_E2E_REPO/tests/terminal-e2e/fixtures/mock-provider.ts" \
  "$@"
