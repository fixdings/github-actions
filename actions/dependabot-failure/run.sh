#!/usr/bin/env bash
# Run by actions/dependabot-failure/action.yml once a run on a Dependabot branch has failed.
# Files it on the branch's open PR as ONE issue, or comments on that issue when it is open
# already, and keeps `Closes #<issue>` in the PR's body. A run attempt is recorded by a marker,
# so a re-run of this job adds nothing. A failed read fails the job; a re-run is safe.
set -eo pipefail

# 1. The branch's open PR, at the head that failed. A newer push gets its own run, so a stale
#    failure files nothing. A branch name is only ever quoted. `--head` matches a fork's branch
#    of the same name too, and a fork can push the same commit: Dependabot's PR is this repo's,
#    and Dependabot opened it. The run's actor is not checked: a person updating the PR from its
#    base starts its runs. gh names the app's login `app/dependabot`.
DEPENDABOT=app/dependabot
pr=$(gh pr list --head "$HEAD_BRANCH" --state open --json number,headRefOid,body,isCrossRepository,author \
  --jq "[.[] | select((.isCrossRepository | not) and .author.login == \"$DEPENDABOT\")] | first // {}")
PR=$(printf '%s' "$pr" | jq -r '.number // ""')
if [ -z "$PR" ]; then
  echo "No open PR by $DEPENDABOT from $HEAD_BRANCH: nothing to file."
  exit 0
fi
if [ "$(printf '%s' "$pr" | jq -r '.headRefOid')" != "$HEAD_SHA" ]; then
  echo "PR #$PR has moved past $HEAD_SHA: its newer run reports for it."
  exit 0
fi

# The issue's title, one per PR; the exact title is what finds it again.
TITLE="Dependabot PR #$PR failed CI"
# Written into every report, so a re-run of the same attempt is seen.
MARKER="<!-- dependabot-failure run=$RUN_ID attempt=$RUN_ATTEMPT -->"

# 2. The run attempt's failed jobs, each linked. A run that failed before any job ran (a broken
#    workflow file) lists none, and the run link stands alone.
jobs=$(gh api "repos/$GH_REPO/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs?per_page=100" --paginate \
  --jq '.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | "- [\(.name)](\(.html_url)): \(.conclusion)"')
f=$(mktemp)
{
  printf '%s\n\n' "$MARKER"
  printf '**%s** failed on #%s at %s: %s\n' "$WORKFLOW_NAME" "$PR" "$HEAD_SHA" "$RUN_URL"
  [ -n "$jobs" ] && printf '\n%s\n' "$jobs"
} > "$f"

# 3. The open issue, by exact title, from the REST list of open issues: never the search, whose
#    index lags a new issue, so the next failure of the same push (queued behind this run in
#    the caller's group) would miss it and file a second. The list holds PRs too. A closed
#    issue is left closed; a failure after it files a new one.
issue=$(gh api "repos/$GH_REPO/issues?state=open&per_page=100" --paginate \
  --jq ".[] | select(.pull_request == null and .title == $(jq -rn --arg t "$TITLE" '$t | @json')) | .number" | sed -n 1p)
if [ -n "$issue" ]; then
  if gh issue view "$issue" --json body,comments --jq '.body, .comments[].body' | grep -qF "$MARKER"; then
    echo "Run $RUN_ID attempt $RUN_ATTEMPT is on #$issue already."
  else
    gh issue comment "$issue" --body-file "$f" > /dev/null
    echo "Added run $RUN_ID attempt $RUN_ATTEMPT to #$issue."
  fi
else
  url=$(gh issue create --title "$TITLE" --body-file "$f")
  issue=${url##*/}
  echo "Filed PR #$PR's failure: $url"
fi

# 4. `Closes #<issue>` in the PR's body, so the merge closes the issue. Dependabot may rewrite the
#    body when it updates the PR; the next failure puts the line back.
body=$(printf '%s' "$pr" | jq -r '.body // ""')
if printf '%s\n' "$body" | grep -Eqi "(^|[^[:alnum:]])(close[sd]?|fix(e[sd])?|resolve[sd]?) #$issue([^0-9]|$)"; then
  exit 0
fi
b=$(mktemp)
printf '%s\n\nCloses #%s\n' "$body" "$issue" > "$b"
gh pr edit "$PR" --body-file "$b" > /dev/null
echo "Linked #$issue from PR #$PR's body."
