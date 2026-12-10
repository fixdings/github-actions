// The caller workflows a repo installs, listed in callers/manifest.json and fetched from here by
// a repo's setup, all in callers/ — this repo runs none of them. Each calls a reusable workflow
// of this repo, so the two halves must agree on what crosses between them — the file, the
// inputs, the secret, and above all the permissions, since a called job can only narrow its
// caller's and a missing one fails every run before it starts. ONE copy of each.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { workflowInterface } from "../scripts/workflow-interface.mjs";
import { REPO_DIR, repoFile, test } from "./helpers.mjs";

console.log();
console.log("callers");

const CALLERS_DIR = "callers/";
// Only the reusable workflows a caller calls are read from here; no caller lives here.
const REUSABLE_DIR = ".github/workflows/";
const REMOTE = "fixdings/github-actions/.github/workflows/";
const manifest = JSON.parse(repoFile(`${CALLERS_DIR}manifest.json`));
// By installed name: each is installed as .github/workflows/<its file name>.
const SOURCE = Object.fromEntries(manifest.callers.map((c) => [basename(c.source), c.source]));
const CALLERS = Object.keys(SOURCE).sort();
const caller = (f) => repoFile(SOURCE[f]);
const usesOf = (src) => src.match(/^ {4}uses: (\S+)$/m)?.[1];

// A block of `key: value` lines at `indent`, directly under the `head` line, comments skipped.
const block = (src, head, indent) => {
  const m = src.match(new RegExp(`^${head}\\n((?: {${indent}}.*\\n|\\n)*)`, "m"));
  if (!m) return null;
  const out = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(new RegExp(`^ {${indent}}([\\w-]+):(.*)$`));
    if (kv) out[kv[1]] = kv[2].replace(/#.*$/, "").trim();
  }
  return out;
};
const LEVEL = { none: 0, read: 1, write: 2 };

// Every caller file in callers/ is a caller to install, and the manifest names each one once:
// a caller added without it would never reach a repo.
test("the manifest lists exactly the caller files, each once, with a known group", () => {
  assert.equal(CALLERS.length, manifest.callers.length, "two callers would install under one name");
  const callerFiles = readdirSync(join(REPO_DIR, CALLERS_DIR)).filter((f) => /\.ya?ml$/.test(f)).map((f) => CALLERS_DIR + f);
  assert.deepEqual(callerFiles.sort(), manifest.callers.map((c) => c.source).sort(),
    "every workflow file in callers/ must be in callers/manifest.json, and nothing else");
  for (const p of callerFiles) assert.ok(usesOf(repoFile(p))?.startsWith(REMOTE), `${p}: does not call a released workflow of this repo`);
  for (const c of manifest.callers) assert.ok(["claude", "auto-merge", "dependabot"].includes(c.group), `${c.source}: group ${c.group}`);
});

test("every caller calls a reusable workflow of this repo, all at one floating major", () => {
  const majors = new Set();
  for (const f of CALLERS) {
    const uses = usesOf(caller(f));
    const m = uses?.match(new RegExp(`^${REMOTE.replace(/[./]/g, "\\$&")}([\\w-]+\\.yml)@(v\\d+)$`));
    assert.ok(m, `${f}: uses ${uses} — expected ${REMOTE}<file>.yml@v<major>`);
    majors.add(m[2]);
    const target = REUSABLE_DIR + m[1];
    assert.ok(existsSync(join(REPO_DIR, target)), `${f}: ${target} does not exist`);
    assert.match(repoFile(target), /^ {2}workflow_call:$/m, `${f}: ${target} is not a reusable workflow`);
  }
  assert.equal(majors.size, 1, `the callers pin different majors: ${[...majors]}`);
});

test("every caller grants each permission its reusable job asks for", () => {
  for (const f of CALLERS) {
    const src = caller(f);
    const granted = block(src, " {4}permissions:", 6);
    assert.ok(granted, `${f}: no job permissions block`);
    // Every job's permissions, merged with the workflow level — not just the first job's block.
    const { permissions: asked, unread } = workflowInterface(repoFile(REUSABLE_DIR + usesOf(src).split("/").pop().split("@")[0]));
    // A `permissions: write-all` or `{ … }` block is not parsed, so it would drop out silently.
    assert.deepEqual(unread.filter((u) => u.startsWith("permissions:")), [], `${f}: a permissions block the check cannot read — one entry per line`);
    assert.ok(Object.keys(asked).length, `${f}: the reusable workflow declares no permissions`);
    for (const [scope, level] of Object.entries(asked)) {
      assert.ok((LEVEL[granted[scope]] ?? 0) >= LEVEL[level],
        `${f}: the reusable job asks for ${scope}: ${level}, the caller grants ${granted[scope] ?? "nothing"} — every run would fail before it starts`);
    }
  }
});

test("every caller passes exactly the reusable workflow's secrets by name, and only its inputs", () => {
  const used = new Set();
  for (const f of CALLERS) {
    const src = caller(f);
    assert.doesNotMatch(src, /secrets: inherit/, `${f}: inherit does not cross owners`);
    const target = repoFile(REUSABLE_DIR + usesOf(src).split("/").pop().split("@")[0]);
    const wants = Object.keys(block(target, " {4}secrets:", 6) ?? {});
    const passes = block(src, " {4}secrets:", 6) ?? {};
    assert.deepEqual(Object.keys(passes).sort(), wants.sort(), `${f}: secrets passed vs declared`);
    for (const [name, value] of Object.entries(passes)) {
      assert.equal(value, `\${{ secrets.${name} }}`, `${f}: ${name} is handed over by name`);
      used.add(name);
    }
    const inputs = Object.keys(block(target, " {4}inputs:", 6) ?? {});
    for (const key of Object.keys(block(src, " {4}with:", 6) ?? {})) {
      assert.ok(inputs.includes(key), `${f}: with ${key}, which the reusable workflow does not declare`);
    }
  }
  assert.deepEqual([...used].sort(), [...manifest.secrets].sort(), "manifest.json secrets are the ones the callers pass");
});

test("each caller's manifest entry names the repo variables it reads", () => {
  for (const c of manifest.callers) {
    const vars = [...repoFile(c.source).matchAll(/\$\{\{\s*vars\.(\w+)\s*\}\}/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(vars)].sort(), [...c.vars].sort(), `${c.source}: vars`);
  }
});

test("each caller's manifest entry names the secrets it passes, and the top-level list is their union", () => {
  const union = new Set();
  for (const c of manifest.callers) {
    const passed = Object.keys(block(repoFile(c.source), " {4}secrets:", 6) ?? {});
    assert.deepEqual(passed.sort(), [...(c.secrets ?? [])].sort(), `${c.source}: secrets`);
    for (const s of passed) union.add(s);
  }
  assert.deepEqual([...union].sort(), [...manifest.secrets].sort(), "manifest.json secrets are the union of the callers' secrets");
});

// Every caller lives in callers/, the one copy there is.
test("every caller lives in callers/", () => {
  for (const c of manifest.callers) {
    assert.equal(c.source, CALLERS_DIR + basename(c.source), `${c.source}: a caller lives in ${CALLERS_DIR}`);
  }
});

// The shape each caller owns.
const collapsed = (s) => s.replace(/\s+/g, " ");
const concurrencyBlock = (src) => {
  const m = src.match(/^concurrency:\n(?: .*\n|\n)*/m);
  assert.ok(m, "no workflow-level concurrency block");
  return m[0];
};
const triggers = (src) => {
  const on = src.match(/^on:\n(?: .*\n|\n)*/m);
  assert.ok(on, "no trigger block");
  return [...on[0].matchAll(/^ {2}(\w+):$/gm)].map((m) => m[1]);
};

// A workflow-level group is taken when the run is CREATED, before the called job's `if` runs, so
// a run the `if` will reject still occupies the group — and a group holds only ONE pending run,
// so a third arrival cancels the queued one. Measured: the action's own tracking comment (actor
// claude[bot]) queued into the real run's group and was cancelled. Routing it to a per-run group
// is what keeps it from evicting real work.
test("the tag caller keeps non-working runs out of the shared concurrency group", () => {
  const group = collapsed(concurrencyBlock(caller("claude.yml")));
  // Every run the tag workflow's job `if` rejects goes to the no-op group: the exact negation of
  // that `if`, so a comment without "@claude" cannot take the one pending slot either.
  const jobIf = collapsed(repoFile(REUSABLE_DIR + "tag.yml").match(/^ {4}if: \|\n((?: {6}.*\n)+)/m)[1]).trim();
  assert.equal(jobIf, "github.actor != 'fixdings[bot]' && contains(github.event.comment.body, '@claude')",
    "tag.yml's job if changed — the no-op group below must stay its negation");
  assert.match(group, /\$\{\{ \(github\.actor == 'fixdings\[bot\]' \|\| !contains\(github\.event\.comment\.body, '@claude'\)\) && format\('claude-noop-/,
    "every run the job `if` rejects must stay out of the shared group");
  assert.match(group, /format\('claude-noop-\{0\}', github\.run_id\)/,
    "the escape group must be unique per run, or the phantoms just contend with each other");
  assert.match(group, /format\('claude-\{0\}', github\.event\.issue\.number \|\| github\.event\.pull_request\.number\)/,
    "real runs must still share one group per issue/PR");
  assert.match(group, /cancel-in-progress: false/, "this job commits — never kill it mid-write");
});

// Typing "@claude" in a comment is meant to be the ONLY way in. A label trigger fans out
// (1 + N webhooks for an N-label issue) and `pull_request_review` fires on a review body
// nobody thinks of as a message to Claude, so both were dropped; this keeps them dropped.
test("the tag caller starts only from a comment", () => {
  assert.deepEqual(triggers(caller("claude.yml")), ["issue_comment", "pull_request_review_comment"]);
});

test("the review caller runs on its PR's pushes, a newer push cancelling the older run", () => {
  const src = caller("claude-code-review.yml");
  assert.deepEqual(triggers(src), ["pull_request"]);
  assert.match(concurrencyBlock(src), /cancel-in-progress: true/);
});

// `workflow_run` runs the DEFAULT branch's copy, so the PR under review cannot rewrite the gate
// or its own fixer. Both match the review by NAME here; the path pin is in the called job's `if`.
test("the gate and the fixer callers run on workflow_run of the review, by its name", () => {
  const reviewName = caller("claude-code-review.yml").match(/^name: (.*)$/m)[1];
  for (const [f, cancel] of [["claude-auto-merge.yml", "true"], ["claude-review-fix.yml", "false"]]) {
    const src = caller(f);
    assert.deepEqual(triggers(src), ["workflow_run"], `${f}: only workflow_run runs the default branch's copy`);
    assert.equal(src.match(/workflows: \[(.*)\]/)[1], reviewName, `${f}: workflow_run matches the review workflow by name`);
    assert.match(concurrencyBlock(src), new RegExp(`cancel-in-progress: ${cancel}`), `${f}: cancel-in-progress`);
    // A workflow_run run is recorded against the DEFAULT branch's last commit, so `watch-pr`
    // cannot find it by the PR head sha — it matches the run's title (`displayTitle`) instead.
    const title = src.match(/^run-name: (.*)$/m);
    assert.ok(title, `${f}: no top-level run-name, so its run cannot be matched to a PR head`);
    assert.match(title[1], /\$\{\{ github\.event\.workflow_run\.head_sha \}\}/, `${f}: the run-name must carry the reviewed head sha`);
  }
});

// A Dependabot PR's own run has a read-only token, so the failure is filed from the default
// branch's `workflow_run` that follows it: every workflow by name, Dependabot branches only. A run
// the called job's `if` rejects must not take the branch's one pending slot.
test("the Dependabot failures caller runs on workflow_run of any workflow on a Dependabot branch", () => {
  const src = caller("dependabot-ci-failures.yml");
  assert.deepEqual(triggers(src), ["workflow_run"]);
  assert.match(src, /^ {4}workflows: \["\*"\]$/m, "every workflow, so the caller installs unchanged");
  assert.match(src, /^ {4}branches: \["dependabot\/\*\*"\]$/m, "only a Dependabot branch's runs start it");
  const group = collapsed(concurrencyBlock(src));
  assert.doesNotMatch(group, /actor/, "a person's run on the PR (an update from its base) files too, so it takes the branch's group");
  assert.match(group, /github\.event\.workflow_run\.conclusion != 'failure' && github\.event\.workflow_run\.conclusion != 'timed_out'/,
    "a green run stays out of the group");
  assert.match(group, /format\('dependabot-ci-failures-noop-\{0\}', github\.run_id\)/, "one group per rejected run");
  assert.match(group, /format\('dependabot-ci-failures-\{0\}', github\.event\.workflow_run\.head_branch\)/, "one group per branch");
  assert.match(group, /cancel-in-progress: false/, "it writes: never kill it mid-write");
});

// The gate and the fixer pin the review by this path in their job `if`, so it is an interface.
test("the review caller is installed at the path the gate and the fixer pin", () => {
  for (const wf of ["auto-merge.yml", "review-fix.yml"]) {
    assert.match(repoFile(REUSABLE_DIR + wf), /workflow_run\.path == '\.github\/workflows\/claude-code-review\.yml'/, wf);
  }
  assert.ok(CALLERS.includes("claude-code-review.yml"), "installed under its own name, so at .github/workflows/claude-code-review.yml");
});

// A reusable workflow that gains a required input fails every caller not passing it, and the
// README is where an installer reads what each input means.
test("every caller passes each input its workflow requires, and the README documents every input", () => {
  const readme = repoFile("README.md");
  for (const f of CALLERS) {
    const src = caller(f);
    const target = usesOf(src).split("/").pop().split("@")[0];
    const { inputs } = workflowInterface(repoFile(REUSABLE_DIR + target));
    const passed = Object.keys(block(src, " {4}with:", 6) ?? {});
    for (const [name, { required }] of Object.entries(inputs)) {
      if (required) assert.ok(passed.includes(name), `${f}: ${target} requires input ${name}, which the caller does not pass`);
      assert.ok(readme.includes(`\`${name}\``), `README.md does not document ${target}'s input \`${name}\``);
    }
  }
});
