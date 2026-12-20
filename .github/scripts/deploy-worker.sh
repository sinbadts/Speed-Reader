#!/usr/bin/env bash
# Uploads worker/inbox-worker.js to the existing Cloudflare worker, keeping
# everything that was set up in the Cloudflare dashboard.
#
# How it keeps your settings: it reads the bindings of the version that is live
# now (the INBOX storage, the ANTHROPIC_API_KEY secret, any plain variables such
# as AI_MODELS) and asks Cloudflare to carry each one over unchanged ("inherit").
# Cloudflare never sends secret values here, and this script never prints IDs.
# It also keeps the compatibility date/flags and the Logs (observability) setting.
# Afterwards it checks that the new live version has the same bindings, and fails
# loudly if not.
#
# Needs: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID. Optional: WORKER_NAME, CF_API.
set -euo pipefail

WORKER_NAME="${WORKER_NAME:-speed-reader-inbox}"
SCRIPT_FILE="${SCRIPT_FILE:-worker/inbox-worker.js}"
CF_API="${CF_API:-https://api.cloudflare.com/client/v4}"
BASE="$CF_API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$WORKER_NAME"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Call the Cloudflare API; stop with Cloudflare's own error text if it fails.
cf() {
  local out="$1"; shift
  local code
  code=$(curl -sS -o "$out" -w '%{http_code}' -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$@")
  if [[ "$code" != 2* ]] || [[ "$(jq -r '.success // false' "$out" 2>/dev/null)" != "true" ]]; then
    echo "::error::Cloudflare said no (HTTP $code): $(jq -c '[.errors[]? | {code, message}]' "$out" 2>/dev/null || echo 'no details')"
    exit 1
  fi
}

live_version() {
  cf "$TMP/deployments.json" "$BASE/deployments"
  jq -r '.result.deployments[0].versions | max_by(.percentage) | .version_id // empty' "$TMP/deployments.json"
}

echo "Reading the live version of $WORKER_NAME…"
OLD_ID="$(live_version)"
[[ -n "$OLD_ID" ]] || { echo "::error::No live version found for $WORKER_NAME."; exit 1; }
cf "$TMP/old.json" "$BASE/versions/$OLD_ID"
cf "$TMP/settings.json" "$BASE/script-settings"

echo "Bindings carried over:"
jq -r '.result.resources.bindings // [] | .[] | "  \(.name) (\(.type))"' "$TMP/old.json"
if ! jq -e '.result.resources.bindings // [] | any(.name == "INBOX")' "$TMP/old.json" >/dev/null; then
  echo "::error::The live worker has no INBOX binding, so this would not be a working inbox. Nothing was changed."
  exit 1
fi

jq -n --slurpfile v "$TMP/old.json" --slurpfile s "$TMP/settings.json" '
  ($v[0].result.resources) as $r
  | ($s[0].result) as $set
  | {
      main_module: "inbox-worker.js",
      bindings: [($r.bindings // [])[] | {type: "inherit", name: .name}],
      compatibility_date: ($r.script_runtime.compatibility_date // "2024-09-23"),
      compatibility_flags: ($r.script_runtime.compatibility_flags // [])
    }
  + (if $set.observability then {observability: $set.observability} else {} end)
  + (if $set.logpush != null then {logpush: $set.logpush} else {} end)
  + (if $set.tail_consumers then {tail_consumers: $set.tail_consumers} else {} end)
' > "$TMP/metadata.json"

echo "Uploading the new code…"
cf "$TMP/upload.json" -X PUT "$BASE?bindings_inherit=strict" \
  -F "metadata=<$TMP/metadata.json;type=application/json" \
  -F "inbox-worker.js=@$SCRIPT_FILE;filename=inbox-worker.js;type=application/javascript+module"

echo "Checking the new live version…"
NEW_ID="$(live_version)"
cf "$TMP/new.json" "$BASE/versions/$NEW_ID"
names() { jq -c '[.result.resources.bindings // [] | .[] | "\(.name):\(.type)"] | sort' "$1"; }
if [[ "$NEW_ID" == "$OLD_ID" ]]; then
  echo "::error::Cloudflare accepted the upload but the live version did not change."
  exit 1
fi
if [[ "$(names "$TMP/old.json")" != "$(names "$TMP/new.json")" ]]; then
  echo "::error::Bindings changed. Before: $(names "$TMP/old.json") After: $(names "$TMP/new.json")"
  exit 1
fi
echo "Done: $WORKER_NAME is running the new code, with the same bindings and secrets."
