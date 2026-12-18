#!/usr/bin/env bash
# The published Postiz CLI with an API key and our own URL, against the throwaway stack.
set -euo pipefail
export HOME="$RUNNER_TEMP/cli-home"
mkdir -p "$HOME"
export POSTIZ_API_KEY POSTIZ_API_URL=http://localhost:5000/api
POSTIZ_API_KEY=$(jq -r .key "$STATE_FILE")
cd "$RUNNER_TEMP"
cli() { npx --yes postiz@2.0.35 "$@" 2> >(grep -v "npm warn" >&2); }
body() { sed '1d'; } # the first line is the CLI's own heading

cli auth:status | grep 'Credentials are valid. 1 integration'
cli integrations:list | body | jq -e 'length == 1 and .[0].id == "synthetic-channel"'
video=$(cli upload "$MEDIA_DIR/a.mp4" | body | jq -er .path)
cli posts:create -c '<p>cli video</p>' -m "$video" -s 2027-12-31T12:00:00Z -t draft \
  -i synthetic-channel --settings '{"who_can_reply_post":"everyone"}' --no-shortLink | tee created.txt
id=$(body < created.txt | jq -er '.[0].postId')
posts() { cli posts:list --startDate 2027-12-01T00:00:00Z --endDate 2028-01-31T00:00:00Z | body; }
posts | jq -e --arg id "$id" '.posts[] | select(.id == $id) | .state == "DRAFT"'
cli posts:delete "$id"
posts | jq -e --arg id "$id" '[.posts[] | select(.id == $id)] | length == 0'
echo "CLI OK: status, channel list, video upload, draft, posts list, delete"
