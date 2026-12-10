---
paths:
  - ".github/workflows/release.yml"
  - ".github/workflows/release-check.yml"
  - "scripts/**"
  - "tests/release.test.mjs"
  - "tests/breaking.test.mjs"
  - ".github/pull_request_template.md"
---

# Releases

- **Every merge into `main` that changes something a caller runs releases (see the `SHIPPED` bullet below), and the squash commit's subject picks the version.** `.github/workflows/release.yml` runs the suite, then `scripts/release-version.sh` bumps from the highest `vX.Y.Z` tag over every subject since it: `feat!:`/`<type>(scope)!:` → major, `feat:` → minor, anything else → patch. Subjects only: a commit body (the PR description, or the squashed commits) never moves the bump, so a `BREAKING CHANGE:` footer alone does nothing — the `!` does. The job pushes the version and the floating major (`v1`, `v2`) in one `--atomic` push, the major under a `--force-with-lease`, and publishes a GitHub Release whose notes list the PRs since the previous version. Each part is done only if it is not yet, so re-running a release that failed part-way finishes it. Don't tag by hand.
- **The PR title is the release decision.** Set the repo's squash title to the PR title (`PR_TITLE`): under `COMMIT_OR_PR_TITLE` a one-commit PR's squash subject is that commit's, and the check below reads the PR title. A renamed workflow file, a removed or newly required input or secret, or a new job permission is a `!` — and the callers in `callers/` move with it.
- **The release check holds the title to it.** `.github/workflows/release-check.yml` runs `scripts/breaking-changes.mjs` on every PR (`edited` too, so a title fix re-runs it): it compares the reusable workflows' interface (`scripts/workflow-interface.mjs`) at the last release tag with the PR, and fails when something breaks a caller and neither the title nor a subject merged since that tag has a `!` (a pending major already carries every later break). It also fails when a caller in `callers/` does not pin the major the PR releases: the base's, or the next one when the title or a subject already merged since the base tag has a `!` (`release-version.sh` bumps once over all of them). Both checks report before it exits. Run it by hand with `node scripts/breaking-changes.mjs` to list what a branch breaks. Its rules and the tests' agree because they share that parser; the title pattern is held equal to `release-version.sh`'s by `tests/breaking.test.mjs`.
- **A caller change reaches a repo only when its setup is re-run**, which fetches the callers `callers/manifest.json` lists from the floating major tag. A change that leaves installed callers working is a minor or patch; one they break without a re-run (a new required permission, input or secret) is a `!`.
- **Callers pin the floating major.** `v1` keeps the old `reusable-claude*.yml` names. Once a newer major exists the older one gets no further release from `main`; a fix for it would need a branch off its last tag, which this workflow does not release.
- **Only a push to `main` releases, plus `workflow_dispatch` by hand.** The auto-merge gate merges with the fixdings-approval app's token, and an app-token merge starts a `push` run like a person's. The release tags and publishes as the fixdings-releaser app (this repo's `FIXDINGS_RELEASER_APP_CLIENT_ID` variable and `FIXDINGS_RELEASER_APP_PRIVATE_KEY` secret); without them every release fails at the mint.
- **Only a change a caller runs releases.** `SHIPPED` in `release-version.sh` is the six reusable workflows, `actions/` and `callers/`; a merge changing none of them (docs, tests, `scripts/`, this repo's own workflows) releases nothing, and its subject counts in the next shipped release's bump. A new reusable workflow goes in `SHIPPED` — the release test fails until it does.
