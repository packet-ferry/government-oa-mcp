#!/bin/bash
set -euo pipefail
# Execute under EACH restricted OS identity before enabling security-sensitive integration.
# No sudo, user creation, permissions changes, business reads, or service restarts occur here.
for protected in "${OA_PRIVATE_DIR:?set OA_PRIVATE_DIR}" "${OA_MODEL_CREDENTIALS:?set OA_MODEL_CREDENTIALS}"; do
  if test -r "$protected" || test -x "$protected"; then
    echo "FAIL: restricted identity can access protected resource" >&2
    exit 1
  fi
done
if test -n "${OA_ASSISTANT_SOCKET:-}" && ! test -w "$OA_ASSISTANT_SOCKET"; then
  echo "FAIL: broker socket is not accessible" >&2
  exit 1
fi
echo "PASS: supplied private resources inaccessible under current identity"
