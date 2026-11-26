#!/bin/bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo "Run with sudo." >&2; exit 1; }
label=com.government-oa.cloud
base=/var/db/oa-cloud-sync
plist=/Library/LaunchDaemons/$label.plist
/usr/bin/install -d -m 0700 -o _oa_cloud -g wheel "$base/logs"
/usr/libexec/PlistBuddy -c "Set :StandardErrorPath $base/logs/worker.stderr.log" "$plist"
if ! /usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$plist" >/dev/null 2>&1; then
  /usr/libexec/PlistBuddy -c "Add :WorkingDirectory string $base/runtime" "$plist"
fi
/usr/bin/plutil -lint "$plist"
if /bin/launchctl print "system/$label" >/dev/null 2>&1; then
  /bin/launchctl bootout "system/$label"
fi
/bin/launchctl bootstrap system "$plist"
for ((attempt=0; attempt<10; attempt++)); do
  if [[ -f "$base/publish/publish.sqlite" ]] &&
     /bin/launchctl print "system/$label" | /usr/bin/grep -q 'state = running'; then
    echo "Cloud worker is running and its publish database exists."
    exit 0
  fi
  /bin/sleep 1
done
/bin/launchctl print "system/$label" | /usr/bin/grep -E 'state =|last exit' || true
if [[ -f "$base/logs/worker.stderr.log" ]]; then
  /usr/bin/tail -5 "$base/logs/worker.stderr.log"
fi
exit 1
