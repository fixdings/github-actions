#!/usr/bin/env bash
# Run by actions/auto-merge/action.yml. GitHub ran an inline `run:` under `bash -e` with
# pipefail; a script invoked as a file gets neither, so it sets them itself.
set -eo pipefail
# Shared with the other actions: actions/lib/, in the same sparse checkout.
. "$GITHUB_ACTION_PATH/../lib/run-comment.sh"
. "$GITHUB_ACTION_PATH/../lib/needs-human.sh"
. "$GITHUB_ACTION_PATH/../lib/trust.sh"

# Who the gate's approval is from and how its body opens: together they pick out the gate's own
# approvals, so only those are ever dismissed. GITHUB_TOKEN acts as `github-actions[bot]`; a
# caller's GitHub App token as `<slug>[bot]`, which auto-merge.yml passes in as GATE_BOT. The
# GITHUB_TOKEN login stays the gate's too, so approvals left before a repo moved to an app (or
# by a run that fell back to GITHUB_TOKEN) are still dismissed.
TOKEN_BOT='github-actions[bot]'
GATE_BOT="${GATE_BOT:-$TOKEN_BOT}"
GATE_APPROVAL_PREFIX='The Claude review of '

# Entries: a trailing `/` is a directory prefix, `**/dir/` a directory of that name at any
# depth, no `/` is a file name at any depth, anything else an exact path, a leading `!` an
# exception, and `@default` the built-in list, so a repo adds paths without copying it. A
# path is sensitive when a plain entry matches it and no exception does. The built-in list
# adds the claude-code-action restore set (`.mcp.json` … `.husky/`), files that run code or
# instruct Claude, and the devcontainer config, which sets the firewall, mounts and tokens an
# agent inside it gets — at any depth, for a person who opens a sub-folder. A file the config
# names outside it (a root Dockerfile or compose file, an env file, a script a lifecycle
# command runs) is the repo's to add: those are free-form paths and commands, not parsed here.
builtin_sensitive='.github/ .claude/ !.claude/specs/ **/.devcontainer/ .devcontainer.json CLAUDE.md CLAUDE.local.md .mcp.json .claude.json .gitmodules .ripgreprc .husky/'
sensitive="${REVIEW_SENSITIVE_PATHS:-@default}"

# No apostrophe inside any of these programs: each is one single-quoted shell word.
SENSITIVE_AWK='
BEGIN {
  r = split(list, raw, " "); k = split(builtin, b, " "); n = 0
  for (i = 1; i <= r; i++) {
    if (raw[i] == "@default") { for (j = 1; j <= k; j++) e[++n] = b[j] }
    else e[++n] = raw[i]
  }
}
{
  path = $0; base = path; sub(/.*\//, "", base); hit = 0; ex = 0
  for (i = 1; i <= n; i++) {
    p = e[i]; neg = 0
    if (substr(p, 1, 1) == "!") { neg = 1; p = substr(p, 2) }
    if (substr(p, 1, 3) == "**/" && p ~ /\/$/) m = (index("/" path, substr(p, 3)) > 0)
    else if (p ~ /\/$/) m = (index(path, p) == 1)
    else if (index(p, "/") == 0) m = (base == p)
    else m = (path == p)
    if (m) { if (neg) ex = 1; else hit = 1 }
  }
  if (hit && !ex) print path
}'
# Every verdict line outside a code fence, so a review quoting the grammar is not read
# as its verdict. The caller wants exactly one.
VERDICT_AWK='
{ sub(/\r$/, ""); sub(/[[:space:]]+$/, "") }
/^[[:space:]]*```/ { fence = !fence; next }
!fence && /^VERDICT: (CLEAN|BLOCKING [1-9][0-9]*)$/ { print }'
# A land PR body's `## Members` section: the lines after its heading, up to the next
# `## ` heading. It becomes the land squash's commit body.
MEMBERS_AWK='
{ sub(/\r$/, "") }
/^## Members[[:space:]]*$/ { on = 1; next }
on && /^## / { exit }
on { print }'
# How many reviewers stand at "changes requested", over every page (`jq -s`). Only
# APPROVED, CHANGES_REQUESTED and DISMISSED set a decision — a later COMMENTED leaves a
# request standing — and the latest one per reviewer wins (ids grow with time). With
# approvals at 0 GitHub would merge past a request, so the gate stops on it instead.
# Only reviewers with write access count, as in GitHub's own review decision: an
# outsider's request is a comment, not a block anyone can place on any PR.
REVIEWS_JQ='
add // []
| map(select(.author_association == "OWNER" or .author_association == "MEMBER" or .author_association == "COLLABORATOR"))
| map(select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED"))
| group_by(.user.login // "")
| map(max_by(.id) | select(.state == "CHANGES_REQUESTED"))
| length'

# The comment a stop posts: the opener `watch-pr` reads, the detail, and what the user
# does about THIS reason. A token outside the six is a typo here, so it fails rather
# than post a comment no reader recognises.
comment_body() {
  local todo
  case "$1" in
    needs-human) todo="Review the listed paths or the author's change yourself; merge it, or push and play." ;;
    review-failed) todo="Open the review run (linked above); fix the cause and re-run it, then play. A re-run keeps the workflow version the run started with, so a failure a new release fixes needs a fresh run instead: push to the branch, or close and reopen the PR." ;;
    merge-refused) todo="Fix the named check or refusal, then play." ;;
    conflict) todo="Merge the base in and push; an agent's watch does this itself, a hand-made PR needs you." ;;
    changes-requested) todo="Answer the reviewer's request, push, then play." ;;
    gate-error) todo="Re-run the gate run (linked above), or merge it yourself." ;;
    *) return 1 ;;
  esac
  printf '**Not merged: %s — %s.**\n\n' "$1" "$2"
  if [ -n "$3" ]; then printf '%s\n\n' "$3"; fi
  printf '**What to do:** %s\n' "$todo"
}

# Label + one comment; the body goes through a file so no PR-controlled text (file
# names) is ever echoed into the log, where it could issue workflow commands.
needs_human() {
  local f
  f=$(mktemp)
  comment_body "$1" "$2" "$3" > "$f"
  gh pr comment "$PR" --body-file "$f" || echo "::warning::Could not comment on PR #$PR."
  label_needs_human "$PR"
  echo "PR #$PR needs a human: $1."
}

# Approve the reviewed commit, pinned by `commit_id`, so the approval never lands on a later
# push. It needs the Actions setting "Allow GitHub Actions to create and approve pull
# requests"; without it the approval is refused — a warning, and `approve_note` says why.
approve_head() {
  approve_note=""
  if ! gh api -X POST "repos/$GH_REPO/pulls/$PR/reviews" -f event=APPROVE -f commit_id="$HEAD_SHA" \
      -f body="${GATE_APPROVAL_PREFIX}$HEAD_SHA is clean; approved by the auto-merge gate." >/dev/null; then
    echo "::warning::Could not approve PR #$PR."
    approve_note=" The gate's approval was refused too: if the repo requires approvals, turn on \"Allow GitHub Actions to create and approve pull requests\" (Settings → Actions → General)."
    return 1
  fi
}

# Dismiss the gate's own earlier approvals of any other commit. GitHub counts an approval of
# an older commit toward required reviews unless the repo dismisses stale ones, so a PR
# approved clean and then pushed to must not keep meeting the rule for code the review did
# not clear — whatever the gate decides about the new head. A failed read or dismissal is a
# warning, never a stop.
dismiss_stale_approvals() {
  local ids id
  ids=$(printf '%s' "$reviews" | jq -rs --arg head "$HEAD_SHA" --arg bot "$GATE_BOT" --arg tokenbot "$TOKEN_BOT" --arg prefix "$GATE_APPROVAL_PREFIX" 'add // [] | .[] | select(.state == "APPROVED" and (.user.login == $bot or .user.login == $tokenbot) and .commit_id != $head and (.body // "" | startswith($prefix))) | .id') || {
    echo "::warning::Could not read the earlier approvals on PR #$PR."
    return 0
  }
  for id in $ids; do
    case "$id" in *[!0-9]*) continue ;; esac
    gh api -X PUT "repos/$GH_REPO/pulls/$PR/reviews/$id/dismissals" -f message="The head moved past the commit this approval cleared." >/dev/null \
      || echo "::warning::Could not dismiss the gate's earlier approval $id on PR #$PR."
  done
}

# 2.9's exception, for the bots a repo runs: a PR opened by GITHUB_TOKEN (a workflow), by
# Claude, by Dependabot, by the gate's own app or by the org's release app (a release workflow's
# PR, opened with its token so the PR's runs start) reads as author_association NONE. Trusted
# outright only in a PRIVATE repo: there only the workflows and the apps installed on the repo act as
# these bots, and an outsider cannot even see it, so the diff is an insider's request. In a
# public repo anyone can write the issue or comment such a bot acts on, so there only the
# fixdings apps and Dependabot are: the approval and release apps act on nothing an outsider
# writes, Dependabot only on the repo's own dependabot.yml (its diff is version bumps; the tag
# workflow still never runs Claude on its PR, whose body quotes upstream release notes), and Claude's
# PR is trusted when the issue it was opened for has a trusted author (`source_trusted`), as the
# tag workflow requires before Claude runs there (actions/tag-trust/run.sh). Any other bot, and
# every other outsider, still stops.
DEPENDABOT_BOT='dependabot[bot]'
# An owner, member or collaborator, an author with write access, or a trusted bot.
trusted_author() {
  case "$author" in OWNER | MEMBER | COLLABORATOR) return 0 ;; esac
  case "$author_perm" in admin | write) return 0 ;; esac
  trusted_bot
}

trusted_bot() {
  [ -n "$pr_author_login" ] || return 1
  if [ "$REPO_PRIVATE" = false ]; then
    case "$pr_author_login" in
      "$APPROVAL_BOT" | "$RELEASER_BOT" | "$DEPENDABOT_BOT") return 0 ;;
      "$CLAUDE_BOT") [ "$source_trusted" = yes ] && return 0 ;;
    esac
    return 1
  fi
  [ "$REPO_PRIVATE" = true ] || return 1
  case "$pr_author_login" in
    "$TOKEN_BOT" | "$CLAUDE_BOT" | "$DEPENDABOT_BOT" | "$GATE_BOT" | "$RELEASER_BOT") return 0 ;;
  esac
  return 1
}

# The stop-or-merge choice, over the facts the reads below gathered — pure, so the suite
# runs it over fixtures. Prints a token and its cause, `skip …`, or `merge`. The ORDER is
# the point:
#  - staleness first (a moved head gets its own review run, and that run's completion
#    decides; a closed or draft PR is not merged), so a stale run gets no label — even a
#    failed one, even past a failed read. Only the PR read itself cannot wait for it.
#  - a truncated file list before anything judged from it: the workflow and sensitive
#    checks would be guesses.
#  - an edited review workflow before a failed or verdict-less review: the action skips
#    a PR that edits it while its run still passes, so that is the real cause.
decide() {
  local count
  if [ "$failed" = pull-request ]; then echo "gate-error pull-request"; return; fi
  base_ok=no; case "$pr_base" in "$DEFAULT_BRANCH" | group/*) base_ok=yes ;; esac
  if [ "$pr_state" != open ] || [ "$pr_draft" != false ] || [ "$base_ok" != yes ] || [ "$pr_head" != "$HEAD_SHA" ]; then
    echo "skip stale"; return
  fi
  if [ -n "$failed" ]; then echo "gate-error $failed"; return; fi
  if [ "$nfiles" != "$pr_files" ]; then echo "needs-human toomany"; return; fi
  # An edited review workflow is never merged here. A trusted author's clean round is approved,
  # so a repo that requires an approval lets a person merge it (the author cannot approve their
  # own PR); the approval rests on a review the PR could have rewritten, so a person reads it.
  if [ -n "$wf_changed" ]; then
    if trusted_author && [ "$RUN_CONCLUSION" = success ] && [ "$verdicts" = "VERDICT: CLEAN" ] && [ "${changes:-0}" = 0 ]; then
      echo "needs-human workflow-approve"
    else
      echo "needs-human workflow"
    fi
    return
  fi
  trusted_author || { echo "needs-human outsider"; return; }
  # A sensitive change with a clean review is approved but never merged: a person merges it.
  if [ -n "$hits" ]; then
    if [ "$RUN_CONCLUSION" = success ] && [ "$verdicts" = "VERDICT: CLEAN" ] && [ "${changes:-0}" = 0 ]; then
      echo "needs-human sensitive-approve"
    else
      echo "needs-human sensitive"
    fi
    return
  fi
  count=$(printf '%s' "$verdicts" | grep -c . || true)
  # review.yml fails a finished round on a BLOCKING verdict, so a failed run with one BLOCKING
  # verdict is a blocked round, not a failed review: it falls through to `skip blocking`.
  if [ "$RUN_CONCLUSION" != success ] && ! { [ "$count" -eq 1 ] && case "$verdicts" in "VERDICT: BLOCKING "*) true ;; *) false ;; esac; }; then
    echo "review-failed run"; return
  fi
  if [ "$count" -ne 1 ]; then echo "review-failed verdict"; return; fi
  if [ "${changes:-0}" != 0 ]; then echo "changes-requested"; return; fi
  if [ "$verdicts" != "VERDICT: CLEAN" ]; then echo "skip blocking"; return; fi
  if [ -n "$is_land" ] && [ -z "$(printf '%s' "$members" | tr -d '[:space:]')" ]; then echo "needs-human members"; return; fi
  echo merge
}

# The reads. Each is checked — a failure records the FIRST failed read and goes on,
# so it becomes a `gate-error` stop naming the read (after the staleness check), not a
# job that dies unseen under `bash -e`.
failed=""
fail() { failed=${failed:-$1}; }

# 1. The PR: state, draft, head, base, its changed-file count — and the author's
#    association with the repo (an outside author's diff wrote the verdict's input, so
#    it is not trusted to merge). Its head branch says whether it is a group's land PR.
pr=$(gh api "repos/$GH_REPO/pulls/$PR" --jq '[.state, .draft, .head.sha, .base.ref, .author_association, .changed_files, .head.ref, .user.login] | @tsv') || fail pull-request
IFS=$'\t' read -r pr_state pr_draft pr_head pr_base author pr_files pr_head_ref pr_author_login <<< "$pr"

# 1b. The author's permission on the repo, read only when the association does not
#     already trust them. `author_association` hides an org member whose membership is
#     private (the gate's token sees them as an outsider), so write or admin access
#     trusts the author too: it is the access an insider's association stands for.
#     Maintain reads as write. A 404 is "not a collaborator", not a failed read.
author_perm=""
case "$author" in
  OWNER | MEMBER | COLLABORATOR) ;;
  *)
    if [ -n "$pr_author_login" ]; then
      perm_err=$(mktemp)
      if author_perm=$(gh api "repos/$GH_REPO/collaborators/$pr_author_login/permission" --jq .permission 2>"$perm_err"); then :
      elif grep -qF '(HTTP 404)' "$perm_err"; then author_perm=none
      else author_perm=""; fail author-permission
      fi
    fi ;;
esac

# 1c. In a public repo, the issue Claude's PR was opened for: its branch is
#     `claude/issue-<n>-<timestamp>`, pushed by Claude alone. A trusted author makes the PR
#     trusted; any other branch, or an outsider's issue, leaves it an outsider's.
source_trusted=""
if [ "$REPO_PRIVATE" = false ] && [ "$pr_author_login" = "$CLAUDE_BOT" ]; then
  source_issue=${pr_head_ref#claude/issue-}; source_issue=${source_issue%%-*}
  case "$pr_head_ref:$source_issue" in
    claude/issue-*:*[!0-9]* | claude/issue-*:) ;;
    claude/issue-*)
      issue=$(gh api "repos/$GH_REPO/issues/$source_issue" --jq '[.user.login, .author_association] | @tsv') || fail source-issue
      if [ -n "$issue" ]; then
        IFS=$'\t' read -r issue_login issue_assoc <<< "$issue"
        rc=0; trusted_login "$GH_REPO" "$issue_login" "$issue_assoc" || rc=$?
        case "$rc" in 0) source_trusted=yes ;; 2) fail source-issue ;; esac
      fi ;;
  esac
fi

# A land PR — head `group/<g>`, base the default branch — squashes with its body's
# `## Members` section as the commit body, so the land commit names every member's PRs.
# A member's PR INTO `group/<g>` is not one.
is_land=""
case "$pr_head_ref" in group/*) [ "$pr_base" = "$DEFAULT_BRANCH" ] && is_land=yes ;; esac
members=""
if [ -n "$is_land" ]; then
  land_body=$(gh api "repos/$GH_REPO/pulls/$PR" --jq .body) || fail land-body
  members=$(printf '%s\n' "$land_body" | awk "$MEMBERS_AWK")
fi

# 2. The changed files, paginated (`gh pr view --json files` stops at 100 with no
#    paging). Each file's old name too, so renaming a file AWAY is a change to it. The
#    endpoint itself stops at 3000 files, so the count is compared with the PR's
#    `changed_files` and a short list stops rather than pass unseen paths.
files_json=$(gh api --paginate "repos/$GH_REPO/pulls/$PR/files?per_page=100") || fail changed-files
nfiles=$(printf '%s' "$files_json" | jq -s 'add // [] | length') || fail changed-files
files=$(printf '%s' "$files_json" | jq -rs 'add // [] | .[] | .filename, (.previous_filename // empty)') || fail changed-files

# 3. Did the PR touch the review workflow? A PR that edits it can drop the reviewer and
#    print a CLEAN of its own — so an edit, a delete or a rename away is never merged
#    here, whatever the sensitive-path list (a repo override may leave out `.github/`).
#    Judged from the PR's own file list, NOT by comparing the head's blob with the
#    default branch's: a `pull_request` run uses the merge ref, so a PR that does not
#    touch the file ran the default's copy, even when it is merely behind it.
wf_changed=""
if printf '%s\n' "$files" | grep -qxF -- "$REVIEW_WORKFLOW"; then wf_changed=yes; fi

# 4. Sensitive paths, judged from THIS file's list — the default branch's copy — not
#    from the PR.
hits=$(printf '%s\n' "$files" | awk -v list="$sensitive" -v builtin="$builtin_sensitive" "$SENSITIVE_AWK")

# 5. Human change requests.
reviews=$(gh api --paginate "repos/$GH_REPO/pulls/$PR/reviews?per_page=100") || fail reviews
changes=$(printf '%s' "$reviews" | jq -s "$REVIEWS_JQ") || fail reviews

# 6. The verdict, from this run's tracking comment — actions/lib/run-comment.sh, the verify
#    step's own selection, paged from the run's start. Read for a failed run too: review.yml
#    fails a BLOCKING round, and only its verdict tells that from a review that never finished.
comment=$(run_comment "$GH_REPO" "$PR" "$RUN_ID" "$RUN_STARTED_AT") || fail review-comment
body=$(printf '%s' "$comment" | jq -r '.body // ""') || fail review-comment
verdicts=$(printf '%s\n' "$body" | awk "$VERDICT_AWK")

run_link="$GITHUB_SERVER_URL/$GH_REPO/actions/runs/$RUN_ID"
gate_link="$GITHUB_SERVER_URL/$GH_REPO/actions/runs/$GITHUB_RUN_ID"
decision=$(decide)
# Every decision dismisses the gate's stale approvals — except a stale run's, and a failed PR
# read's, whose head may have moved: there `HEAD_SHA` is not the head, and the approval the
# newer run gave the real head would be the one dismissed.
case "$decision" in
  "skip stale" | "gate-error pull-request") ;;
  *) dismiss_stale_approvals ;;
esac
fresh_run="A re-run keeps the workflow version the run started with, so a failure a new release fixes needs a fresh run instead: push to the branch, or close and reopen the PR."
# No tracking comment at all is not a review with the wrong verdict count: the usual cause is a
# review caller and a gate caller on different majors, which post and read different logins
# (v2's gate read `claude[bot]` while v3's review posts as `fixdings[bot]`), and a re-run of the
# review cannot fix that.
no_comment=""
if [ -z "$failed" ] && [ "$comment" = "{}" ]; then no_comment=yes; fi
no_comment_why="The gate found no review tracking comment by \`$CLAUDE_BOT\` or \`$ACTIONS_BOT\` for the review run ($run_link), so the change is unreviewed and the gate approved nothing. The review and gate callers may be on different versions of fixdings/github-actions: pin both to the same \`@v<major>\`, then push to the branch for a fresh run."
case "$decision" in
  "skip stale")
    echo "Skipped: PR #$PR is $pr_state, draft=$pr_draft, on an accepted base=$(case "$pr_base" in "$DEFAULT_BRANCH" | group/*) echo yes ;; *) echo no ;; esac), head moved=$([ "$pr_head" != "$HEAD_SHA" ] && echo yes || echo no)."
    exit 0 ;;
  "skip blocking")
    echo "Skipped: $verdicts — the review rounds handle it."
    exit 0 ;;
  "gate-error "*)
    needs_human gate-error "the gate could not read \`${decision#gate-error }\`" "The \`gh\` read failed, so nothing was decided — see the gate run: $gate_link"
    exit 0 ;;
  "needs-human toomany")
    needs_human needs-human "too many files to check" "The PR changes $pr_files files, but the files API returned only $nfiles, so the review workflow and the sensitive paths cannot all be checked."
    exit 0 ;;
  "needs-human workflow")
    # Say why nothing was approved, in the order the approval's conditions fail: a crashed
    # review must not read like a judgement on the change.
    if ! trusted_author; then
      why="The author is not an owner, member or collaborator and has no write access, so the gate approved nothing."
    elif [ "$RUN_CONCLUSION" != success ] && ! case "$verdicts" in "VERDICT: BLOCKING "*) true ;; *) false ;; esac; then
      why="The review run failed, so the change is unreviewed and the gate approved nothing: re-run it first ($run_link). $fresh_run"
    elif [ -n "$no_comment" ]; then
      why=$no_comment_why
    elif [ "$(printf '%s' "$verdicts" | grep -c . || true)" -ne 1 ]; then
      why="The review left no single verdict, so the change is unreviewed and the gate approved nothing: re-run it first ($run_link). $fresh_run"
    elif [ "${changes:-0}" != 0 ]; then
      why="A reviewer requested changes, so the gate approved nothing."
    else
      why="The review is not clean, so the gate approved nothing."
    fi
    needs_human needs-human "this PR changes the review workflow" "This PR edits, deletes or renames \`$REVIEW_WORKFLOW\`, so the review that ran cannot be trusted to have been the real one. $why"
    exit 0 ;;
  "needs-human workflow-approve")
    if approve_head; then approved="The review is clean, so the gate approved $HEAD_SHA; a person reads the change and merges it."
    else approved="The review is clean, but the gate could not approve $HEAD_SHA: turn on \"Allow GitHub Actions to create and approve pull requests\" (Settings → Actions → General)."; fi
    needs_human needs-human "this PR changes the review workflow" "This PR edits, deletes or renames \`$REVIEW_WORKFLOW\`, so the review that ran cannot be trusted to have been the real one. $approved"
    exit 0 ;;
  "needs-human outsider")
    # What the trust check read, so a wrong stop is diagnosable from the log. All three
    # are GitHub-controlled: two enums and a login, which is [A-Za-z0-9-] (plus `[bot]`).
    echo "Outsider: author_association=${author:-unread}, permission=${author_perm:-unread}, login=${pr_author_login:-unread}."
    needs_human needs-human "the author is not an owner, member or collaborator, and has no write access" "The verdict was written by a model that read an outside author's diff, so it does not merge on its own."
    exit 0 ;;
  "needs-human sensitive")
    # Say why nothing was approved: without it this comment reads like the clean case's,
    # though the review may have failed and never looked at the change.
    if [ "$RUN_CONCLUSION" != success ] && ! case "$verdicts" in "VERDICT: BLOCKING "*) true ;; *) false ;; esac; then
      why="The review run failed, so the change is unreviewed and the gate approved nothing: re-run it first ($run_link). $fresh_run"
    elif [ -n "$no_comment" ]; then
      why=$no_comment_why
    elif [ "$(printf '%s' "$verdicts" | grep -c . || true)" -ne 1 ]; then
      why="The review left no single verdict, so the change is unreviewed and the gate approved nothing: re-run it first ($run_link). $fresh_run"
    elif [ "${changes:-0}" != 0 ]; then
      why="A reviewer requested changes, so the gate approved nothing."
    else
      why="The review is not clean, so the gate approved nothing."
    fi
    needs_human needs-human "it changes sensitive paths" "$(printf '%s\n\n```\n%s\n```' "$why" "$hits")"
    exit 0 ;;
  "needs-human sensitive-approve")
    # Approved from the clean verdict alone (no wait on checks): a person merges it.
    if approve_head; then approved="The review is clean, so the gate approved $HEAD_SHA; a person merges it."
    else approved="The review is clean, but the gate could not approve $HEAD_SHA: turn on \"Allow GitHub Actions to create and approve pull requests\" (Settings → Actions → General)."; fi
    needs_human needs-human "it changes sensitive paths" "$(printf '%s\n\n```\n%s\n```' "$approved" "$hits")"
    exit 0 ;;
  "review-failed run")
    needs_human review-failed "the review run failed" "Review run: $run_link"
    exit 0 ;;
  "review-failed verdict")
    if [ -n "$no_comment" ]; then
      needs_human review-failed "the gate found no review tracking comment" "$no_comment_why"
    else
      needs_human review-failed "the review left no single verdict" "The run's tracking comment does not hold exactly one \`VERDICT:\` line. Review run: $run_link"
    fi
    exit 0 ;;
  changes-requested)
    needs_human changes-requested "a reviewer requested changes" "$changes reviewer(s) currently request changes on this PR."
    exit 0 ;;
  "needs-human members")
    needs_human needs-human "the land PR has no ## Members section" "A PR from group/${pr_head_ref#group/} into the default branch squashes with its member list as the commit body; add the section, then run /spec-workflow:land ${pr_head_ref#group/}."
    exit 0 ;;
  merge) ;;
  *)
    echo "::error::Unknown gate decision."
    exit 1 ;;
esac

# 7. Every other check on the head is green. `--watch` waits out pending ones (this
#    workflow's own run is not among them: a workflow_run job reports on the default
#    branch, not the PR). Merging past a red check is what auto-merge would refuse too.
#    `--watch` has no limit of its own, and the job's `timeout-minutes: 30` would kill
#    the job with no label and no comment — so the wait is capped below it (leaving
#    room for the merge and the stop), and a check still pending then is a stop too.
#    Every check counts, not only `--required` ones: a red optional check stops the merge
#    though GitHub's own rules would allow it — an unattended merge waits for a person.
checks_minutes=20
checks_rc=0
timeout "${checks_minutes}m" gh pr checks "$PR" --watch --interval 30 > /dev/null || checks_rc=$?
if [ "$checks_rc" -eq 124 ]; then
  needs_human merge-refused "checks are still pending after $checks_minutes min" "The review is clean, but \`gh pr checks $PR\` was still waiting on a check after $checks_minutes minutes — see the gate run: $gate_link"
  exit 0
fi
# `--watch` exits 1 for a red check AND for a failed read, so its code only says when to
# look. The verdict is one `--json` read, and its output decides whenever it is a JSON
# list, whatever the exit code: gh 2.101 exits 0 there whatever the checks say, and a gh
# that returned the plain codes (1 red, 8 pending) must not turn a red check into a read
# error. With no JSON, gh's "no checks reported" is a stop of its own, the rest a failed
# read. The read is capped like the watch, so a hung API stops with a label, not a killed job.
checks_err=$(mktemp)
checks_unread="the gate could not read \`checks\`"
# One parse decides the output's kind — `list`, `empty`, or anything else (`[]` followed by
# junk fails jq, so it is not `empty`). The read's own exit code is not consulted.
checks_kind=""
if ! { checks_json=$(timeout 2m gh pr checks "$PR" --json name,bucket 2> "$checks_err"); checks_kind=$(printf '%s' "$checks_json" | jq -r 'if type != "array" then "other" elif length == 0 then "empty" else "list" end' 2> /dev/null); }; then
  checks_kind=other
fi
if [ "$checks_kind" = empty ] || { [ "$checks_kind" != list ] && grep -q '^no checks reported' "$checks_err"; }; then
  needs_human merge-refused "no checks reported on the head" "The review is clean, but \`gh pr checks $PR\` found no checks on the head — see the gate run: $gate_link"
  exit 0
elif [ "$checks_kind" != list ]; then
  # gh's error into the log the comment links, each line prefixed so none is read as a
  # workflow command.
  sed 's/^/gh: /' "$checks_err" >&2
  needs_human gate-error "$checks_unread" "The \`gh\` read failed, so nothing was decided — see the gate run: $gate_link"
  exit 0
fi
# One pass tags each check that is not green `red` (fail, cancel) or `pending` (anything
# else: `pending`, a bucket gh adds later, a malformed entry). It cannot fail on a list —
# a jq error here would kill the job with no stop. Names go into a fenced block, one per
# line, so backticks are dropped and line breaks flattened.
not_green=$(printf '%s' "$checks_json" | jq -r '.[] | (if type == "object" then . else {name: tostring, bucket: null} end) | select(.bucket != "pass" and .bucket != "skipping") | "\(if .bucket == "fail" or .bucket == "cancel" then "red" else "pending" end)\t\(.name // "" | tostring | gsub("`"; "") | gsub("[\t\r\n]"; " ")) (\(.bucket))"')
red=$(printf '%s\n' "$not_green" | awk -F '\t' '$1 == "red" { print $2 }')
pending=$(printf '%s\n' "$not_green" | awk -F '\t' '$1 == "pending" { print $2 }')
if [ -n "$red" ]; then
  needs_human merge-refused "a check on the head is not green" "$(printf 'The review is clean, but these checks are not green — see the gate run: %s\n\n```\n%s\n```' "$gate_link" "$red")"
  exit 0
elif [ -n "$pending" ] && [ "$checks_rc" -ne 0 ]; then
  # The watch ended early with checks still running — its own read failed, or a check
  # it saw red was re-run since: either way nothing was decided.
  needs_human gate-error "$checks_unread" "$(printf '`gh pr checks --watch` stopped (exit %s) while these checks had not finished — a failed read, or a red check re-run since — so nothing was decided. See the gate run: %s\n\n```\n%s\n```' "$checks_rc" "$gate_link" "$pending")"
  exit 0
elif [ -n "$pending" ]; then
  # The watch finished, then a check had not: a re-run, or a state gh does not call done.
  needs_human merge-refused "a check on the head is still pending" "$(printf 'The review is clean, but these checks had not finished when the wait ended — see the gate run: %s\n\n```\n%s\n```' "$gate_link" "$pending")"
  exit 0
fi

# 7b. Approve the reviewed commit, so a repo that requires 1+ approvals can merge it. A
#     refused approval is only a warning — a repo at 0 approvals merges anyway, and one that
#     needs it gets the merge refusal below, naming the setting.
approve_head || true

# 8. Merge exactly the reviewed commit: `--match-head-commit` refuses if anything was
#    pushed since. Step 10 deletes the head branch. Accepted, and
#    documented: a merge made with GITHUB_TOKEN creates no new workflow run, so
#    the default branch gets no `push` workflow for it (GitHub docs, "Triggering a
#    workflow from a workflow"). A land PR's squash is titled `feat(group): <g> (#<PR>)`
#    with its `## Members` section as the body, passed through a file so no PR text
#    becomes a shell word or a log line; any other PR keeps GitHub's default message.
if [ -n "$is_land" ]; then
  body_file=$(mktemp)
  printf '%s\n' "$members" > "$body_file"
  merge_cmd=(gh pr merge "$PR" --squash --match-head-commit "$HEAD_SHA" --subject "feat(group): ${pr_head_ref#group/} (#$PR)" --body-file "$body_file")
else
  merge_cmd=(gh pr merge "$PR" --squash --match-head-commit "$HEAD_SHA")
fi
# A transient GitHub failure of the merge call (a 5xx, GraphQL "Something went wrong" or a
# timeout, a rate limit, a dropped connection) is tried again, a bounded few times with a
# growing wait: 3 tries, 10 s then 20 s apart. Anything else — not mergeable, a branch rule, a
# conflict, a head that moved — is a refusal and stops at once. A failed call may still have
# merged (a timeout after the write), so the PR's state is read after each transient failure,
# the last try's too, before a retry or a refusal.
merge_tries=3
merge_wait_seconds=10
transient_error='HTTP 5[0-9][0-9]|HTTP 429|something went wrong|timed? ?out|rate limit|abuse detection|secondary rate|connection (reset|refused)|unexpected EOF|no such host|temporary failure|TLS handshake|could not resolve host|dial tcp'
merge_err=$(mktemp)
merge_try=1
merge_ok=""
while :; do
  if "${merge_cmd[@]}" 2> "$merge_err"; then merge_ok=1; break; fi
  sed 's/^/gh: /' "$merge_err" >&2
  if ! grep -qiE "$transient_error" "$merge_err"; then break; fi
  if [ "$merge_try" -lt "$merge_tries" ]; then
    sleep $((merge_wait_seconds * merge_try))
    merge_try=$((merge_try + 1))
    retry=1
  else
    retry=""
  fi
  # The state is read after every transient failure, the last try's included: it too may have
  # merged (a timeout after the write).
  if [ "$(gh pr view "$PR" --json state --jq .state 2> /dev/null)" = MERGED ]; then merge_ok=1; break; fi
  if [ -z "$retry" ]; then break; fi
done
if [ -z "$merge_ok" ]; then
  # The error gh gave, flattened and capped, for the comment: backticks dropped so it cannot
  # close its fence, no line a workflow command.
  merge_error=$(tr -d '`' < "$merge_err" | tr '\r\n\t' '   ' | head -c 500)
  # 8b. Why. A base that moved since the review — another PR landed, and this head now
  #     conflicts with it or is behind it — is `conflict`, not `merge-refused`: the author
  #     merges the base in (an agent's watch does it itself). GitHub computes `mergeable`
  #     lazily, so UNKNOWN is read again, a bounded few times. A failed read, or any other
  #     state, is today's `merge-refused`. Both keep the label: a hand-made PR nobody
  #     watches must not be missed.
  state_tries=5
  state_wait_seconds=3
  state_try=1
  mergeable=""
  merge_status=""
  while :; do
    if ! merge_state=$(gh pr view "$PR" --json mergeable,mergeStateStatus --jq '[.mergeable, .mergeStateStatus] | @tsv'); then
      mergeable=""; merge_status=""; break
    fi
    IFS=$'\t' read -r mergeable merge_status <<< "$merge_state"
    if [ "$mergeable" != UNKNOWN ] || [ "$state_try" -ge "$state_tries" ]; then break; fi
    state_try=$((state_try + 1))
    sleep "$state_wait_seconds"
  done
  case "$mergeable:$merge_status" in
    CONFLICTING:* | *:DIRTY | *:BEHIND)
      needs_human conflict "the base moved since the review" "GitHub reads the PR as \`mergeable: $mergeable\`, \`mergeStateStatus: $merge_status\`: the base branch moved after the review, and this head now conflicts with it or is behind it. \`gh pr merge --squash --match-head-commit $HEAD_SHA\` failed — see the gate run: $gate_link.$approve_note"
      exit 0 ;;
  esac
  needs_human merge-refused "the merge was refused" "$(printf '`gh pr merge --squash --match-head-commit %s` failed after %s of %s tries — see the gate run: %s.%s\n\nThe error:\n\n```\n%s\n```' "$HEAD_SHA" "$merge_try" "$merge_tries" "$gate_link" "$approve_note" "$merge_error")"
  exit 0
fi
echo "Merged PR #$PR at $HEAD_SHA."

# 9. Close the issues the PR links (`Closes #n`). GitHub closes them for a merge a person
#    makes, but not for one made with GITHUB_TOKEN — measured: every gate merge left its
#    linked issue open, every hand merge closed it within seconds. Only this repo's issues:
#    a link to another repo's issue carries a number that means something else here. The
#    PR is merged already, so a failure here is a warning, never a stop.
if ! linked=$(gh pr view "$PR" --json closingIssuesReferences --jq '.closingIssuesReferences[] | "\(.repository.owner.login)/\(.repository.name) \(.number)"'); then
  echo "::warning::Could not read the issues PR #$PR closes; close them by hand."
  linked=""
fi
for n in $(printf '%s\n' "$linked" | awk -v repo="$GH_REPO" '$1 == repo && $2 ~ /^[0-9]+$/ { print $2 }'); do
  gh issue close "$n" --reason completed --comment "Closed by #$PR, merged by the auto-merge gate (a merge made with GITHUB_TOKEN does not close linked issues itself)." \
    || echo "::warning::Could not close issue #$n."
done

# 10. Delete the merged head branch, as the repo's delete-branch-on-merge would for a person's
#     merge — it does not fire for a merge made with GITHUB_TOKEN, as linked issues stay open
#     (step 9). Never the default or a protected branch, nor one an open PR targets (a
#     group branch while a member PR is open on it). The PR is merged, so every failure is
#     a warning, never a stop. A merge made with the gate's App token DOES fire
#     delete-branch-on-merge, so the branch may already be gone: a 404 on the read or a
#     "Reference does not exist" on the delete is that, not a failure.
skip=""
gone=""
ref_err=$(mktemp)
if [ "$HEAD_BRANCH" = "$DEFAULT_BRANCH" ]; then skip="it is the default branch"
elif ! protected=$(gh api "repos/$GH_REPO/branches/$HEAD_BRANCH" --jq .protected 2>"$ref_err"); then
  if grep -qF '(HTTP 404)' "$ref_err"; then gone=1
  else cat "$ref_err" >&2; echo "::warning::Could not read whether $HEAD_BRANCH may be deleted; delete it by hand."
  fi
elif [ "$protected" = "true" ]; then skip="it is protected"
elif ! based=$(gh pr list --base "$HEAD_BRANCH" --state open --json number --jq length); then
  echo "::warning::Could not read whether $HEAD_BRANCH may be deleted; delete it by hand."
elif [ "$based" != "0" ]; then skip="$based open PR(s) target it"
# stdout to /dev/null: on an error gh prints the response body there with no newline, which
# would run into the warning below and keep GitHub from reading it as an annotation.
elif ! gh api -X DELETE "repos/$GH_REPO/git/refs/heads/$HEAD_BRANCH" >/dev/null 2>"$ref_err"; then
  if grep -qF 'Reference does not exist' "$ref_err"; then gone=1
  else cat "$ref_err" >&2; echo "::warning::Could not delete branch $HEAD_BRANCH; delete it by hand."
  fi
fi
[ -z "$skip" ] || echo "::notice::Kept branch $HEAD_BRANCH: $skip."
[ -z "$gone" ] || echo "Branch $HEAD_BRANCH is already deleted."
# The review's open findings are filed by followups.yml, on the merge's `closed` event.
