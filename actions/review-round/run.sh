#!/usr/bin/env bash
# Run by actions/review-round/action.yml. GitHub ran an inline `run:` under `bash -e` with
# pipefail; a script invoked as a file gets neither, so it sets them itself.
set -eo pipefail
# Shared with the other actions: actions/lib/, in the same sparse checkout.
. "$GITHUB_ACTION_PATH/../lib/run-comment.sh"

# This round is 1 + the PR's reviews that reached a verdict (actions/lib/run-comment.sh says
# what counts). A failed read fails the step, loudly: a status line with a made-up round would
# read as true, and the fixer stops on it.
done_rounds=$(finished_rounds "$REPO" "$PR") || {
  echo "::error::Could not read PR #$PR's comments, so the review round is unknown. Re-run the review; this is not a verdict on the code."
  exit 1
}
n=$((done_rounds + 1))
# The repo variable is set by the repo's setup only while auto-merge is on; unset
# (or anything but a whole number >= 1) means no auto-merge, whose budget is 3 — the
# same rule watch-pr applies when it reads the variable, so the two never disagree.
default_budget=3
case "$BUDGET" in
  ''|0*|*[!0-9]*) budget=$default_budget ;;
  *) budget=$BUDGET ;;
esac
echo "Round $n of $budget."
echo "n=$n" >> "$GITHUB_OUTPUT"
echo "budget=$budget" >> "$GITHUB_OUTPUT"
