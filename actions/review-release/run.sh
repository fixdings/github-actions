#!/usr/bin/env bash
# Run by actions/review-release/action.yml. GitHub ran an inline `run:` under `bash -e` with
# pipefail; a script invoked as a file gets neither, so it sets them itself.
set -eo pipefail
# Shared with the other actions: actions/lib/, in the same sparse checkout.
. "$GITHUB_ACTION_PATH/../lib/trust.sh"

if [ "$PR_AUTHOR" != "$RELEASER_BOT" ]; then
  echo "PR #$PR is not the release app's; the review runs."
  exit 0
fi

# The PR's author says who opened it, not who pushed to it since. So every commit must be the
# app's too, and made by GitHub for it (`web-flow`, verified): a commit's author alone is free
# text in a `git push`. The last one must be the head under review, which also catches a list the
# endpoint cut short (it stops at 250). Anything else, a failed read included, gets the review.
commits=$(gh api --paginate "repos/$REPO/pulls/$PR/commits?per_page=100") || {
  echo "::warning::Could not read PR #$PR's commits, so the review runs."
  exit 0
}
ours=$(printf '%s' "$commits" | jq -s --arg bot "$RELEASER_BOT" --arg head "$HEAD_SHA" '
  add // []
  | (last.sha == $head)
    and all(.[]; .author.login == $bot and .committer.login == "web-flow" and .commit.verification.verified == true)') || ours=""
if [ "$ours" != true ]; then
  echo "PR #$PR holds a commit $RELEASER_BOT did not make through GitHub; the review runs."
  exit 0
fi

# The tracking comment a finished review leaves, in the shape the verify step, the gate and the
# round count read: the job link, one status line, a ticked checklist, one verdict line.
body=$(mktemp)
cat > "$body" <<BODY
**Release PR, not reviewed** —— [View job]($GITHUB_SERVER_URL/$REPO/actions/runs/$RUN_ID)

Round $ROUND_N of $ROUND_BUDGET · VERDICT: CLEAN

### Review checklist
- [x] \`$RELEASER_BOT\` opened this PR and made every commit up to $HEAD_SHA, so Claude did not review it

VERDICT: CLEAN
BODY
gh pr comment "$PR" -R "$REPO" --body-file "$body"
echo "clean=true" >> "$GITHUB_OUTPUT"
