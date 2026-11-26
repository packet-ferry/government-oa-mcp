#!/bin/bash
set -euo pipefail

account=_oa_cloud
private_dir=/Users/majun/oa/data
protected_file=$private_dir/state.sqlite

if [[ $EUID -ne 0 ]]; then
  echo "Run this script with sudo in your Mac terminal." >&2
  exit 1
fi
if [[ ! -f "$protected_file" ]]; then
  echo "Cannot verify isolation: the OA database is missing." >&2
  exit 1
fi

if ! /usr/bin/dscl . -read "/Users/$account" >/dev/null 2>&1; then
  used_ids=$(/usr/bin/dscl . -list /Users UniqueID)
  account_id=
  for ((candidate=499; candidate>=450; candidate--)); do
    if ! /usr/bin/awk -v id="$candidate" '$2 == id { found=1 } END { exit !found }' <<< "$used_ids"; then
      account_id=$candidate
      break
    fi
  done
  if [[ -z "$account_id" ]]; then
    echo "No free service UID in the configured range." >&2
    exit 1
  fi
  /usr/bin/dscl . -create "/Users/$account" UniqueID "$account_id"
  /usr/bin/dscl . -create "/Users/$account" PrimaryGroupID 20
  /usr/bin/dscl . -create "/Users/$account" RealName "OA Cloud Sync"
  /usr/bin/dscl . -create "/Users/$account" NFSHomeDirectory /var/empty
  /usr/bin/dscl . -create "/Users/$account" UserShell /usr/bin/false
  /usr/bin/dscl . -create "/Users/$account" IsHidden 1
  /usr/bin/dscl . -create "/Users/$account" Password '*'
fi

if [[ $(/usr/bin/dscl . -read "/Users/$account" UserShell) != "UserShell: /usr/bin/false" ]] ||
   /usr/bin/id -Gn "$account" | /usr/bin/grep -qw admin; then
  echo "Existing account does not meet the service-account requirements." >&2
  exit 1
fi
/usr/bin/sudo -u "$account" /usr/bin/env OA_PRIVATE_DIR="$private_dir" \
  OA_MODEL_CREDENTIALS="$protected_file" /bin/bash -s \
  < "$(dirname "$0")/verify-isolation.sh"
echo "Service account $account is ready."
