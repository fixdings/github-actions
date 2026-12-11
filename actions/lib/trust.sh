# Sourced, not run: who is trusted to write what a Claude run reads, read the same way by the tag
# workflow's trust step and the auto-merge gate. Trusted is what GitHub itself says, with no repo
# config: an owner, org member or invited collaborator, anyone with write access, or one of the
# fixdings apps.
#
# trusted_login REPO LOGIN ASSOCIATION — returns 0 when trusted, 1 when not, 2 when the
# permission read failed (each caller keeps its own failure handling).
#
# `author_association` hides an org member whose membership is private (an app token sees them as
# CONTRIBUTOR or NONE), so a login it does not trust is read again as a collaborator permission:
# write or admin trusts them (maintain reads as write). A 404 is "not a collaborator", not a
# failed read. A bot is never read: apps are no collaborators, so only the listed ones are trusted.
. "${BASH_SOURCE[0]%/*}/run-comment.sh"
APPROVAL_BOT='fixdings-approval[bot]'
RELEASER_BOT='fixdings-releaser[bot]'

trusted_login() {
  local perm err
  case "$3" in OWNER | MEMBER | COLLABORATOR) return 0 ;; esac
  case "$2" in
    "$CLAUDE_BOT" | "$APPROVAL_BOT" | "$RELEASER_BOT") return 0 ;;
    "" | *"[bot]") return 1 ;;
  esac
  err=$(mktemp)
  if perm=$(gh api "repos/$1/collaborators/$2/permission" --jq .permission 2>"$err"); then :
  elif grep -qF '(HTTP 404)' "$err"; then perm=none
  else rm -f "$err"; return 2
  fi
  rm -f "$err"
  case "$perm" in admin | write) return 0 ;; esac
  return 1
}

# thread_people REPO NUMBER IS_PR — prints everyone who commented on the issue or PR, as
# `login<TAB>association`, once each: its comments and, on a PR, its review comments and reviews,
# every page. Returns non-zero when a read fails.
thread_people() {
  local pages p page all=""
  pages="repos/$1/issues/$2/comments"
  [ "$3" = true ] && pages="$pages repos/$1/pulls/$2/comments repos/$1/pulls/$2/reviews"
  for p in $pages; do
    page=$(gh api --paginate "$p?per_page=100" --jq '.[] | [.user.login // "", .author_association // ""] | @tsv') || return 1
    all+="$page"$'\n'
  done
  printf '%s' "$all" | sort -u
}
