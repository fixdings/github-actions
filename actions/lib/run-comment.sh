# Sourced, not run: the tracking comment a review run posted, read the same way by the review's
# verify step, the review fixer and the auto-merge gate, so the three can never pick different
# comments for one run.
#
# run_comment REPO PR RUN_ID SINCE — prints the comment as JSON, `{}` when there is none; returns
# non-zero when the read fails, so each caller keeps its own failure handling.
#
# Matched by author AND the job link it carries: claude.yml posts its own tracking comment on the
# same PR as the same bot, every earlier round left one too, and anyone may quote a run URL in a
# plain comment.
#
# EVERY PAGE FROM SINCE, the attempt's `run_started_at`. The issue-comments endpoint takes no sort
# or direction, so one unpaged read is the OLDEST 100: on a PR past 100 comments the run's comment
# would never be in it. `since=` filters on UPDATE time, so an edited older comment can come back
# (the created_at filter drops it) but nothing created after SINCE is ever cut. An empty SINCE
# (the start time could not be read) reads every page and filters nothing.
#
# A RE-RUN REUSES THE RUN ID, so a dead attempt leaves a tracking comment that matches the run
# filter just as well as this attempt's — and `first` then picks the dead one forever (run
# 34423995620 on PR #93: attempt 1 stalled, attempt 2 posted a full review, the step still failed
# citing attempt 1's unchecked boxes). The bodies cannot settle it: the job link stops at the run.
# So the boundary is GitHub's own `run_started_at`, which resets on re-run where `created_at` keeps
# the original — any comment older than it belongs to an earlier attempt.
# The login claude-code-action posts and opens PRs as: the fixdings app, whose token the Claude
# workflows hand it as `github_token`.
CLAUDE_BOT='fixdings[bot]'
# The GITHUB_TOKEN login, the other author the search accepts. The gate's no-comment message names
# both, so it always lists exactly the logins searched.
ACTIONS_BOT='github-actions[bot]'

run_comment() {
  local comments
  comments=$(gh api --paginate "repos/$1/issues/$2/comments?per_page=100${4:+&since=$4}") || return 1
  printf '%s' "$comments" | jq -cs --arg run "$3" --arg since "$4" --arg bot "$CLAUDE_BOT" --arg actionsbot "$ACTIONS_BOT" '
    add // []
    | map(select((.user.login // "") == $bot or (.user.login // "") == $actionsbot))
    | map(select((.body // "") | test("actions/runs/" + $run + "([^0-9]|$)")))
    # Both timestamps are GitHub-generated ISO-8601 UTC of fixed width, so a string compare is a
    # chronological one.
    | map(select($since == "" or ((.created_at // "") >= $since)))
    # NO APOSTROPHE anywhere in these comments: the whole program is one single-quoted shell
    # word, so one of them would end it mid-filter.
    # SORTED HERE, not trusted from the API. The tracking comment is opened before Claude starts,
    # so it is the earliest of the comments the run left, and `first` only means that in
    # ascending order.
    # `first`, NOT `last`: `last` picked whatever the reviewer posted later; when that was a
    # "Follow-ups: - [ ] …" list, the verify step read it as an unfinished tracker and called a
    # completed review UNREVIEWED. Position alone, with no "does it look like a tracker" test.
    | sort_by(.id) | first // {}'
}

# finished_rounds REPO PR — prints how many of the PR's reviews reached a verdict; returns non-zero
# when the read fails. The review counts its round as this + 1, so a round is a review that
# finished, never a run: a run a push cancelled, one that crashed or stalled before its verdict
# (its re-run is then the round, not a second one) and one that never started (a fork PR awaiting
# approval, a startup failure) leave no verdict. The comments are this PR's own, so another PR on
# a branch of the same name, earlier or a fork's at the same time, never adds to it.
#
# A finished review is a tracking comment (the bots above, the job link) the verify step would
# pass on its lines: outside code fences, exactly ONE `Round <n> of <b> · ` status line, exactly
# ONE `VERDICT: …` line, and the status line reading that verdict. So a kept `Reviewing…` line
# beside the swapped one, or a status line with no verdict line, is UNREVIEWED here as there, and
# its re-run is that round. Its checklist is not re-checked: a review verify failed on unticked
# boxes alone still reached its verdict. claude.yml's comments carry a job link but never a
# status line. Every page, from the start.
finished_rounds() {
  local comments
  comments=$(gh api --paginate "repos/$1/issues/$2/comments?per_page=100") || return 1
  # Per line: CR and trailing whitespace dropped, fences toggle, as the verify step's awk reads it.
  printf '%s' "$comments" | jq -s --arg bot "$CLAUDE_BOT" --arg actionsbot "$ACTIONS_BOT" '
    def finished:
      split("\n")
      | reduce (.[] | sub("\r$"; "") | sub("\\s+$"; "")) as $l ({fence: false, statuses: [], verdicts: []};
          if ($l | test("^\\s*```")) then .fence = (.fence | not)
          elif .fence then .
          elif ($l | test("^Round [0-9]+ of [0-9]+ · ")) then .statuses += [$l]
          elif ($l | test("^VERDICT: (CLEAN|BLOCKING [1-9][0-9]*)$")) then .verdicts += [$l]
          else . end)
      | . as $r
      | ($r.statuses | length) == 1 and ($r.verdicts | length) == 1
        and ($r.statuses[0] | test("^Round [0-9]+ of [0-9]+ · VERDICT: (CLEAN|BLOCKING [1-9][0-9]*)$"))
        and ($r.statuses[0] | endswith(" · " + $r.verdicts[0]));
    add // []
    | map(select((.user.login // "") == $bot or (.user.login // "") == $actionsbot))
    | map(select((.body // "") | test("actions/runs/[0-9]+")))
    | map(select((.body // "") | finished))
    | length'
}
