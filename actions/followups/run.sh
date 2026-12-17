#!/usr/bin/env bash
# Run by actions/followups/action.yml once a PR has merged. Files every finding the PR's last
# review left open as ONE issue, a `- [ ]` item each, and links it on the PR. A PR no review ran
# on, or whose last review found nothing, files nothing. A failed read fails the job: the PR is
# merged either way, and a re-run is safe, since a PR whose issue exists is skipped.
set -eo pipefail
# Shared with the other actions: actions/lib/, in the same sparse checkout.
. "$GITHUB_ACTION_PATH/../lib/run-comment.sh"
. "$GITHUB_ACTION_PATH/../lib/needs-human.sh"

# 0. A merged PR waits on no one: take off the `needs-human` a stop left, whoever merged it. First,
#    so every exit below has done it.
unlabel_needs_human "$PR" "$LABELS"

# The review caller's path, the interface the fixer and the gate pin too.
REVIEW_WORKFLOW_FILE='claude-code-review.yml'
# The issue's title; an issue already carrying it is what makes a re-run a no-op.
TITLE="Review follow-ups from #$PR"

# Every `[blocking]` or `[non-blocking]` list item outside a code fence (any marker, a bolded
# tag, nested or not), as a `- [ ]` item, with the lines indented past its marker that continue
# it, dedented by the marker's own indent. A blank line inside an item is held, and printed only
# if a continuation follows. A fence that opens inside an item holds everything up to its closing
# fence, column-0 code too (re-indented to the fence, so the filed item keeps it): otherwise the
# closing fence would open a top-level one that swallows every later finding. Any other line
# ends the item. The verdict comment restates every finding still open, so it alone is the list.
# No apostrophe inside: the program is one single-quoted shell word.
FOLLOWUPS_AWK='
function lead(s) { match(s, /^[[:space:]]*/); return RLENGTH }
function out(s) { if (lead(s) >= ind) return substr(s, ind + 1); sub(/^[[:space:]]+/, "", s); return s }
{ sub(/\r$/, "") }
inner {
  s = out($0)
  if (s ~ /[^[:space:]]/ && lead(s) < find) s = substr(pad, 1, find) s
  print s
  if ($0 ~ /^[[:space:]]*```/) inner = 0
  next
}
on && /^[[:space:]]*$/ { held = held "\n"; next }
!fence && /^[[:space:]]*([-*+]|[0-9]+[.)])[[:space:]]+(\*\*)?\[(non-)?blocking\]/ {
  held = ""; on = 1; ind = lead($0)
  sub(/^[[:space:]]*([-*+]|[0-9]+[.)])[[:space:]]+/, "- [ ] "); print; next
}
on && lead($0) > ind {
  printf "%s", held; held = ""; s = out($0); print s
  if (s ~ /^[[:space:]]*```/) { inner = 1; find = lead(s); pad = sprintf("%" find "s", "") }
  next
}
{ held = "" }
/^[[:space:]]*```/ { fence = !fence; on = 0; next }
fence { next }
{ on = 0 }'

# 1. Already filed (a re-run): nothing to do. The search matches words, so `#7` also finds
#    `#70`; the exact title decides.
found=$(gh issue list --state all --search "\"$TITLE\" in:title" --json title,url)
filed=$(printf '%s' "$found" | jq -r --arg t "$TITLE" '[.[] | select(.title == $t)] | first // {} | .url // ""')
if [ -n "$filed" ]; then
  echo "PR #$PR's follow-ups are filed already: $filed"
  exit 0
fi

# 2. The PR's finished review runs, newest first: those on the PR's branch whose head is one of
#    the PR's commits. Not by the run's `pull_requests`, which GitHub empties once the PR is
#    closed, and not by branch alone, which an earlier PR from the same branch name shares. A
#    failed run counts: review.yml fails a BLOCKING round on purpose. A fork PR's review gets no
#    secrets, so its run left no comment and step 3 skips it. A branch name may hold `&`, so it
#    is encoded into the query. NO `status=` filter: with `branch=` it returned no run for a review
#    that had finished minutes before (PR #47), so nothing was filed. Finished is decided here
#    instead: `conclusion` stays null until a run completes, so the success/failure test already
#    drops one still running.
shas=$(gh api "repos/$GH_REPO/pulls/$PR/commits?per_page=100" --paginate --jq '.[].sha' | jq -Rsc 'split("\n") | map(select(length > 0))')
branch=$(jq -rn --arg b "$HEAD_BRANCH" '$b | @uri')
runs=$(gh api "repos/$GH_REPO/actions/workflows/$REVIEW_WORKFLOW_FILE/runs?event=pull_request&branch=$branch&per_page=100" \
  | jq -r --argjson shas "$shas" '[.workflow_runs[] | select((.conclusion == "success" or .conclusion == "failure") and (.head_sha | IN($shas[])))] | sort_by(.run_started_at) | reverse[] | [.id, .run_started_at, .html_url] | @tsv')
if [ -z "$runs" ]; then
  echo "No review ran on PR #$PR: nothing to file."
  exit 0
fi

# 3. The last review that finished: the newest run whose tracking comment (actions/lib/run-comment.sh,
#    the selection the verify step and the gate use) holds a verdict line. A failed run without one
#    never finished, so an earlier round's list stands.
body=""
while IFS=$'\t' read -r run_id run_started run_url <&3; do
  comment=$(run_comment "$GH_REPO" "$PR" "$run_id" "$run_started")
  body=$(printf '%s' "$comment" | jq -r '.body // ""')
  comment_url=$(printf '%s' "$comment" | jq -r '.html_url // ""')
  printf '%s\n' "$body" | grep -Eq '^VERDICT: (CLEAN|BLOCKING [1-9][0-9]*)[[:space:]]*$' && break
  body=""
done 3<<< "$runs"
if [ -z "$body" ]; then
  echo "No review of PR #$PR finished: nothing to file."
  exit 0
fi

# 4. The open findings. Text goes through files only — it quotes the diff. A zero-width space
#    after each `@` and before each `#<digit>` keeps the model's text from pinging people or
#    cross-referencing issues nobody reviewed.
zw=$(printf '\342\200\213')
leftovers=$(printf '%s\n' "$body" | awk "$FOLLOWUPS_AWK" | sed -e "s/@/@$zw/g" -e "s/#\([0-9]\)/#$zw\1/g")
if [ -z "$leftovers" ]; then
  echo "PR #$PR's last review left no finding open: nothing to file."
  exit 0
fi

f=$(mktemp)
printf 'Review findings still open when #%s merged. From the final review: %s\n\n%s\n' \
  "$PR" "${comment_url:-$run_url}" "$leftovers" > "$f"
issue=$(gh issue create --title "$TITLE" --body-file "$f")
# 5. The PR's milestone, when it has one, by number from the event: the REST field takes a closed
#    milestone too, where `gh issue create --milestone` resolves a name. The issue is filed
#    already, so a refusal is a warning.
if [ -n "$MILESTONE" ]; then
  gh api -X PATCH "repos/$GH_REPO/issues/${issue##*/}" -F milestone="$MILESTONE" > /dev/null \
    || echo "::warning::Could not put $issue on PR #$PR's milestone."
fi
gh pr comment "$PR" --body "Follow-ups filed: $issue"
echo "Filed PR #$PR's follow-ups: $issue"
