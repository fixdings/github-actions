#!/usr/bin/env bash
# Run by actions/app-token/action.yml. GitHub ran an inline `run:` under `bash -e` with
# pipefail; a script invoked as a file gets neither, so it sets them itself.
#
# Why not actions/create-github-app-token: its post step (token revocation) runs at the end of the
# job and is handed the same `private-key` input, so in a job that runs the PR's code (`npm test`)
# the key would reach a Node process after that code had a chance to tamper with it. This step has
# no post step: the key lives in this process only. The workflow revokes the token itself.
set -eo pipefail

# The JWT that authenticates as the app (docs.github.com, "Generating a JSON Web Token (JWT) for a
# GitHub App"): RS256, `iss` the Client ID, `iat` 60s back against clock drift, `exp` under 10 min.
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
now=$(date +%s)
header=$(printf '%s' '{"alg":"RS256","typ":"JWT"}' | b64url)
payload=$(jq -cn --arg iss "$CLIENT_ID" --argjson iat "$((now - 60))" --argjson exp "$((now + 540))" '{iat: $iat, exp: $exp, iss: $iss}' | b64url)
signature=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -binary -sign <(printf '%s\n' "$PRIVATE_KEY") | b64url)
jwt="$header.$payload.$signature"
echo "::add-mask::$jwt"

# A JWT is sent as Bearer; gh's own header would say `token`, so it is overridden on each call.
as_app() { GH_TOKEN="$jwt" gh api -H "Authorization: Bearer $jwt" "$@"; }

# `<permission>: <level>` per line → {"<permission>": "<level>"}. A line that is not one is an
# error, never a permission silently dropped.
perms=$(printf '%s\n' "$PERMISSIONS" | jq -Rn '
  [inputs | select(test("\\S"))]
  | map(capture("^\\s*(?<k>[a-z_]+):\\s*(?<v>read|write)\\s*$") // error("not `<permission>: <read|write>`: \(.)"))
  | map({(.k): .v}) | add')

installation=$(as_app "repos/$REPO/installation" --jq .id)
slug=$(as_app app --jq .slug)
token=$(jq -cn --arg repo "${REPO#*/}" --argjson p "$perms" '{repositories: [$repo], permissions: $p}' \
  | as_app -X POST "app/installations/$installation/access_tokens" --input - --jq .token)
echo "::add-mask::$token"
bot_id=$(GH_TOKEN="$token" gh api "users/${slug}%5Bbot%5D" --jq .id)

{
  echo "token=$token"
  echo "app-slug=$slug"
  echo "bot-id=$bot_id"
} >> "$GITHUB_OUTPUT"
