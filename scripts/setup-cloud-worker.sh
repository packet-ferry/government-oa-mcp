#!/bin/bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo "Run with sudo." >&2; exit 1; }
[[ ${SUDO_USER:-} == majun ]] || { echo "Run from the majun account." >&2; exit 1; }
root=/Users/majun/oa
base=/var/db/oa-cloud-sync
account=_oa_cloud
label=com.government-oa.cloud
group=_oa_publish
plist=/Library/LaunchDaemons/$label.plist

/usr/bin/id "$account" >/dev/null
[[ -f "$root/data/secrets/google-oauth.json" && -f "$root/dist/src/cloud/index.js" ]]
/usr/bin/dscl . -read "/Groups/$group" >/dev/null 2>&1 ||
  /usr/sbin/dseditgroup -o create "$group"
/usr/sbin/dseditgroup -o edit -a majun -t user "$group"
/usr/sbin/dseditgroup -o edit -a "$account" -t user "$group"

if /bin/launchctl print "system/$label" >/dev/null 2>&1; then
  echo "Cloud worker is already registered." >&2
  exit 1
fi
/usr/bin/install -d -m 0755 -o root -g wheel "$base" "$base/runtime" "$base/runtime/node_modules"
/usr/bin/install -d -m 0700 -o "$account" -g wheel "$base/secrets"
/usr/bin/install -d -m 2770 -o root -g "$group" "$base/publish"
/bin/chmod 2770 "$base/publish"
for module in cloud security content core; do
  /usr/bin/ditto "$root/dist/src/$module" "$base/runtime/src/$module"
done
/usr/bin/ditto "$root/node_modules/zod" "$base/runtime/node_modules/zod"
printf '%s\n' '{"type":"module"}' > "$base/runtime/package.json"
/usr/sbin/chown -R root:wheel "$base/runtime"
/bin/chmod -R go-w "$base/runtime"
if [[ ! -e "$base/secrets/oauth.json" ]]; then
  /usr/bin/install -m 0600 -o "$account" -g wheel "$root/data/secrets/google-oauth.json" "$base/secrets/oauth.json"
fi
printf '%s\n' '{"publish_dir":"/var/db/oa-cloud-sync/publish","credentials_path":"/var/db/oa-cloud-sync/secrets/oauth.json"}' > "$base/cloud.json"
/usr/bin/sudo -u "$account" /usr/bin/env OA_PRIVATE_DIR="$root/data" OA_MODEL_CREDENTIALS="$root/data/secrets/google-oauth.json" /bin/bash -s < "$root/scripts/verify-isolation.sh"
/usr/bin/sudo -u majun /bin/test -w "$base/publish"
/usr/bin/sudo -u "$account" /bin/test -w "$base/publish"
/usr/bin/sudo -u "$account" /opt/homebrew/bin/node --input-type=module -e '
  import { GoogleAuth } from "/var/db/oa-cloud-sync/runtime/src/cloud/google-auth.js";
  const auth = new GoogleAuth("/var/db/oa-cloud-sync/secrets/oauth.json");
  await auth.request("https://www.googleapis.com/drive/v3/files?pageSize=1&fields=nextPageToken");
  console.log("Cloud account can reach Google Drive.");
'
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>UserName</key><string>$account</string>
<key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>$base/runtime/src/cloud/index.js</string></array>
<key>EnvironmentVariables</key><dict>
<key>OA_CLOUD_CONFIG</key><string>$base/cloud.json</string>
<key>OA_PUBLISH_SHARED_GROUP</key><string>1</string>
<key>OA_PRIVATE_DIR</key><string>$root/data</string>
<key>OA_MODEL_CREDENTIALS</key><string>$root/data/secrets/google-oauth.json</string>
</dict>
<key>Umask</key><integer>7</integer>
<key>KeepAlive</key><true/>
<key>StandardErrorPath</key><string>$base/worker.stderr.log</string>
</dict></plist>
PLIST
/usr/sbin/chown root:wheel "$plist"
/bin/chmod 0644 "$plist"
/usr/bin/plutil -lint "$plist"
/bin/launchctl bootstrap system "$plist"
echo "Cloud worker registered. Verify the running service before connecting the workbench."
