#!/usr/bin/env bash
# Run by actions/tag-trust/action.yml, after the app token is minted and before Claude runs.
# claude-code-action already refuses a commenter without write access, but it hands Claude the
# issue or PR body and EVERY comment on it, and in a public repo anyone writes those. So there:
#  - Claude runs only on an issue or PR whose author is trusted (actions/lib/trust.sh); otherwise
#    it is skipped with one comment saying why.
#  - `actors` names the trusted commenters plus the one who asked, so the action passes Claude only
#    their comments. Never empty: an empty `include_comments_by_actor` passes every comment.
# A private repo, where only insiders can write, is not checked: `actors` stays empty. Only an
# explicit `false` is public; an unread visibility is checked too. A failed read fails the job, so
# Claude never runs on an unchecked thread.
set -eo pipefail
. "$GITHUB_ACTION_PATH/../lib/trust.sh"

out() { echo "$1" >> "$GITHUB_OUTPUT"; }

if [ "$REPO_PRIVATE" = true ]; then
  echo "Private repo: not checked."
  out allowed=true; out actors=
  exit 0
fi

kind=issue; cmd="issue"
[ "$IS_PR" = true ] && { kind="pull request"; cmd="pr"; }

rc=0; trusted_login "$GH_REPO" "$AUTHOR" "$AUTHOR_ASSOCIATION" || rc=$?
if [ "$rc" = 2 ]; then echo "::error::Could not read $AUTHOR's permission on $GH_REPO."; exit 1; fi
if [ "$rc" != 0 ]; then
  echo "Not run: $kind #$NUMBER was opened by $AUTHOR (author_association=${AUTHOR_ASSOCIATION:-unread})."
  gh "$cmd" comment "$NUMBER" \
    --body "**Claude did not run:** this repository is public, and this $kind was opened by \`$AUTHOR\`, who is not an owner, member or collaborator and has no write access. Claude only acts on a trusted author's $kind, so an outsider's text never becomes its instructions. One of them can open a new one restating the request." >/dev/null \
    || echo "::warning::Could not comment on #$NUMBER."
  out allowed=false; out actors=
  exit 0
fi

people=$(thread_people "$GH_REPO" "$NUMBER" "$IS_PR") || { echo "::error::Could not read the comments on #$NUMBER."; exit 1; }

actors="$ACTOR"
skipped=""
while IFS=$'\t' read -r login assoc; do
  [ -n "$login" ] && [ "$login" != "$ACTOR" ] || continue
  case ",$actors," in *",$login,"*) continue ;; esac
  rc=0; trusted_login "$GH_REPO" "$login" "$assoc" || rc=$?
  case "$rc" in
    0) actors="$actors,$login" ;;
    2) echo "::error::Could not read $login's permission on $GH_REPO."; exit 1 ;;
    *) case " $skipped " in *" $login "*) ;; *) skipped="$skipped $login" ;; esac ;;
  esac
done <<< "$people"

echo "Trusted commenters: $actors."
[ -z "$skipped" ] || echo "Comments left out (not trusted):$skipped."
out allowed=true; out "actors=$actors"
