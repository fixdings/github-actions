# Sourced, not run: the `needs-human` label, put on a PR the same way by the review fixer and the
# auto-merge gate — the one label watch-pr and a person look for.
NEEDS_HUMAN_LABEL=needs-human
NEEDS_HUMAN_COLOR=d93f0b
NEEDS_HUMAN_DESCRIPTION="Waiting on a person — see the needs-human comment"

# label_needs_human PR — labels the PR, creating the label first in a repo that has none. Never
# fails: the comment beside it already says what to do, so a missing label is a warning.
label_needs_human() {
  if ! gh pr edit "$1" --add-label "$NEEDS_HUMAN_LABEL"; then
    gh label create "$NEEDS_HUMAN_LABEL" --color "$NEEDS_HUMAN_COLOR" --description "$NEEDS_HUMAN_DESCRIPTION" || true
    gh pr edit "$1" --add-label "$NEEDS_HUMAN_LABEL" || echo "::warning::Could not label PR #$1."
  fi
}

# unlabel_needs_human PR LABELS_JSON — takes the label off a PR that carries it, LABELS_JSON being
# the PR's label names as a JSON array (the event's). Never fails: a left label is a warning. A
# 404 means the label went since the event (watch-pr or a person took it off): nothing to do.
unlabel_needs_human() {
  printf '%s' "$2" | jq -e --arg l "$NEEDS_HUMAN_LABEL" 'index($l) != null' > /dev/null 2>&1 || return 0
  local err
  if ! err=$(gh api -X DELETE "repos/$GH_REPO/issues/$1/labels/$NEEDS_HUMAN_LABEL" 2>&1 > /dev/null); then
    case "$err" in
      *'HTTP 404'*) echo "PR #$1 no longer carries $NEEDS_HUMAN_LABEL." ;;
      *) echo "::warning::Could not remove $NEEDS_HUMAN_LABEL from PR #$1: $err" ;;
    esac
  fi
}
