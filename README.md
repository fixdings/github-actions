# github-actions

Reusable GitHub Actions workflows for the Claude Code integration, and the caller files a repo installs to use them.

| Workflow | Caller | Caller trigger | What it does |
|---|---|---|---|
| `tag.yml` | `claude.yml` | `issue_comment`, `pull_request_review_comment` | Runs Claude when a comment says `@claude`. |
| `review.yml` | `claude-code-review.yml` | `pull_request` | Reviews the PR and ends on `Round <n> of <budget> · VERDICT: CLEAN \| BLOCKING <k>`. A PR that `fixdings-releaser[bot]` opened and made every commit of gets CLEAN without a review. |
| `review-fix.yml` | `claude-review-fix.yml` | `workflow_run` of the review | Fixes a blocking round on a PR Claude opened. |
| `followups.yml` | `claude-review-followups.yml` | `pull_request` `closed` | Once a PR merges, files every finding its last review left open, `[blocking]` and `[non-blocking]`, as one issue `Review follow-ups from #<n>`, on the PR's milestone when it has one, and links it on the PR. A merge made with `GITHUB_TOKEN` starts no workflow, so it files nothing; the gate merges as an app, so its merges do. |
| `auto-merge.yml` | `claude-auto-merge.yml` | `workflow_run` of the review | Merges a PR whose review is CLEAN, or labels it `needs-human`. Opt-in. |
| `dependabot-failures.yml` | `dependabot-ci-failures.yml` | `workflow_run` of any workflow on `dependabot/**` | Files a failed or timed-out run on an open Dependabot PR as one issue `Dependabot PR #<n> failed CI`, listing the failed jobs, and adds `Closes #<issue>` to the PR's body so the merge closes it. A later failure comments on the open issue and puts the line back if Dependabot rewrote the body. The `claude*.yml` callers' runs are skipped. A PR closed unmerged, or merged while its body lacks the line, leaves the issue open. |

## Layout

```
.github/workflows/   the six reusable workflows above, ci.yml, release.yml and release-check.yml, plus installed copies of the callers, pinned to the released major
actions/<name>/      a composite action per scripted step: action.yml and the run.sh it runs
callers/             manifest.json, and every caller a repo installs: claude.yml, claude-code-review.yml, claude-review-fix.yml, claude-review-followups.yml, claude-auto-merge.yml and dependabot-ci-failures.yml
scripts/             this repo's own tooling: release-version.sh, breaking-changes.mjs and the workflow-interface.mjs it shares with the tests
tests/               node tests/all.mjs — no dependencies
```

GitHub loads workflows only from the top level of `.github/workflows/`, so the folders are under `actions/`. A reusable workflow checks out this repo at `job.workflow_sha`, the commit of the workflow being called, and runs its actions from there. A caller pinned to any tag therefore runs the scripts released with it. That uses the `job.workflow_*` context, which GitHub Enterprise Server does not provide.

## Installing the callers

An installer reads `callers/manifest.json` and copies each file it names, unchanged, into the target repo's `.github/workflows/`. There is one copy of each caller, all six in `callers/`, so none of them runs in this repo.

| Field | Meaning |
|---|---|
| `callers[].source` | The file's path in this repo. It is installed as `.github/workflows/<its file name>`. |
| `callers[].group` | `claude`: the four installed together. `auto-merge`: the opt-in gate. `dependabot`: the Dependabot failure filer, needing the fixdings app's variable and key (as Dependabot secrets) like the others. |
| `callers[].vars` | Repo variables the caller reads. The app Client IDs (`FIXDINGS_APP_CLIENT_ID`, `FIXDINGS_APPROVAL_APP_CLIENT_ID`) are required; the rest optional. |
| `callers[].secrets` | Repo or org secrets the caller passes on; all required. |
| `secrets` | Every secret any caller passes on: the union of `callers[].secrets`. |

Fetch them from the **floating major tag the callers pin**, `v3`. Every release moves that tag, so this always gets the latest callers, and they call the workflows of the same release line. The repo is public, so no token is needed:

```sh
curl -fsSL https://raw.githubusercontent.com/fixdings/github-actions/v3/callers/manifest.json
curl -fsSL https://raw.githubusercontent.com/fixdings/github-actions/v3/callers/claude.yml   # each `source`
# or, through gh:
gh api "repos/fixdings/github-actions/contents/callers/claude-auto-merge.yml?ref=v3" -H "Accept: application/vnd.github.raw"
```

The target repo also needs:
- **the fixdings GitHub App** installed on it, and its Client ID and key as the variable `FIXDINGS_APP_CLIENT_ID` and the secret `FIXDINGS_APP_PRIVATE_KEY`, on the repo or shared from the org. Every workflow but the gate acts as it (`fixdings[bot]`): Claude's comments, commits and PRs, the review, the fixer, the follow-ups issue and the Dependabot failure issue. Repository permissions: Contents, Issues, Pull requests and Workflows **write**; Actions, Checks and Commit statuses **read**. Each job mints a token narrowed to what it does, and `workflows: write` goes only to an `@claude` run, which a person started;
- **the secret** `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`). A run on a Dependabot PR reads only **Dependabot secrets**, so to review those PRs and file their failures add `CLAUDE_CODE_OAUTH_TOKEN` and `FIXDINGS_APP_PRIVATE_KEY` there too (`gh secret set <name> --app dependabot`). The review admits `dependabot[bot]`, `github-actions[bot]` (a PR a workflow opened), `fixdings[bot]` (Claude) and `fixdings-releaser[bot]` (the org's release app, the author of a release workflow's PR), but treats them as authors without write access: the action denies them commands that run repository code, such as the test suite. In a private repo the gate trusts a PR from `github-actions[bot]`, `fixdings[bot]`, `dependabot[bot]`, `fixdings-releaser[bot]` or its own app like an insider's; any other bot or outside author, and every bot in a public repo, stops at `needs-human`;
- an **Actions policy** that allows `fixdings/github-actions`, `anthropics/claude-code-action`, `actions/checkout` and `actions/create-github-app-token`;
- for auto-merge: **squash merging** allowed, and **the fixdings-approval GitHub App**, a different identity from `fixdings[bot]` (GitHub refuses an author's approval of its own PR): the variable `FIXDINGS_APPROVAL_APP_CLIENT_ID` and the secret `FIXDINGS_APPROVAL_APP_PRIVATE_KEY`, plus the key as a Dependabot secret to cover Dependabot PRs. Repository permissions: Contents, Pull requests and Issues **write**; Actions, Checks and Commit statuses **read**. The gate approves the reviewed commit before it merges, so required approvals are met without "Allow GitHub Actions to create and approve pull requests". No Code Owners review, which the bot cannot give.

A caller owns `on:`, `run-name:`, `concurrency:` and the job `permissions:`. A called job can only narrow `permissions:`, so a caller's block is the ceiling its workflow needs; don't trim it. Keep the review caller's `name:` and its path, `.github/workflows/claude-code-review.yml`: the fixer and the gate match the review run by both.

### Inputs

- `review.yml` — `round-budget`, from `vars.CLAUDE_CODE_REVIEW_ROUND_BUDGET`: the round budget shown in the status line. Empty, or anything but a whole number of at least 1, means 3.
- `auto-merge.yml` — `sensitive-paths`, from `vars.REVIEW_SENSITIVE_PATHS`: a space-separated list of paths that stop a merge (a clean review of such a PR is still approved, at the reviewed commit, for a person to merge). A PR that edits, deletes or renames `.github/workflows/claude-code-review.yml` is never merged whatever this list says; a trusted author's clean round of it is approved the same way. An entry ending in `/` is a directory prefix, `**/dir/` is a directory of that name at any depth, an entry with no `/` is a file name at any depth, anything else is an exact path, a leading `!` makes an exception, and `@default` stands for the built-in list. Empty means the built-in list: `.github/`, `.claude/` except `.claude/specs/`, `**/.devcontainer/` and `.devcontainer.json`, and the config files claude-code-action restores from the base branch. A list without `@default` replaces it, so to add paths write `@default` first (`@default docker/`) and the list keeps up with later releases; `!entry` takes one out. The devcontainer entries cover the config's own folder only: a file it names outside that folder, such as a root `Dockerfile` or compose file, a build context, an env file or a script a lifecycle command runs, decides the next container too, so keep it in `.devcontainer/` or add it to the list.
- `auto-merge.yml` — `app-client-id`, from `vars.FIXDINGS_APPROVAL_APP_CLIENT_ID`, with the secret `FIXDINGS_APPROVAL_APP_PRIVATE_KEY`: the fixdings-approval app the gate reads, approves and merges as. Required.
- every other workflow — `app-client-id`, from `vars.FIXDINGS_APP_CLIENT_ID`, with the secret `FIXDINGS_APP_PRIVATE_KEY`: the fixdings app they act as. Required.

## Development

`npm test` runs the suite: no dependencies, Node 24. It checks the workflows' allowlists and prompts, the layout above, that every caller grants what its workflow needs, and runs every action script against a fake `gh`. CI runs it on every PR.

This repo's own PRs run the released callers, installed in `.github/workflows/`, never the PR's copy. A change to `review.yml` or `actions/` is first run live once it is released, when every installed caller gets it; the suite is what holds it before then.

## Versions

Callers pin the floating major. `v1` keeps the old `reusable-claude*.yml` file names; `v2` renamed them to the four above; `v3` acts as the fixdings apps instead of the Claude GitHub App and `GITHUB_TOKEN`.

Every merge into `main` that changes something a caller runs (the reusable workflows, `actions/` or `callers/`) is released by `.github/workflows/release.yml`; a docs- or test-only merge waits, and its subject counts in the next release's bump. The conventional-commit type in the squash commit's subject, the PR title, picks the bump; the body never does:

| Subject | Release |
|---|---|
| `feat!: …`, `fix(x)!: …` | major: `v2.0.0`, and a new floating `v2` |
| `feat: …` | minor: `v1.1.0` |
| anything else (`fix:`, `docs:`, `chore:` …) | patch: `v1.0.1` |

The job pushes the version tag and the moved floating major together, atomically, and publishes a [release](https://github.com/fixdings/github-actions/releases) whose notes list the PRs merged since the previous version. A re-run of a release that failed part-way finishes it. Once a newer major exists, the older one gets no more releases from `main`.

A change to a caller reaches a repo only when its setup is re-run. If existing callers break without it (a new required permission, input or secret), it is a `!` change. The `Release check` workflow fails a PR that does this without a `!` in its title: it compares the reusable workflows with the last release, and a workflow removed or renamed, an input or secret removed or newly required, an input's type changed, or a job permission added, needs the `!`. So does a block it cannot read (`permissions: write-all`, a `{ … }` flow map): write those as one entry per line. Editing the title re-runs it.
