// The reusable workflows: what every caller runs. The callers themselves (trigger, `run-name`,
// `concurrency`, `permissions`) are in `callers/` and are tested in `callers.test.mjs`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_DIR, shorthandAfterGlob, test } from "./helpers.mjs";

console.log();
console.log("Claude GitHub workflows");

// The two that run claude-code-action with an allowlist; the gate and the fixer are below.
const REVIEW_WF = ".github/workflows/review.yml";
const WORKFLOWS = [
  ".github/workflows/tag.yml",
  REVIEW_WF,
];

const readWorkflow = (rel) => readFileSync(join(REPO_DIR, rel), "utf8");
// The composite actions the reusable workflows run: actions/<name>/action.yml and its run.sh.
const ACTIONS_DIR = "actions/";
const ACTIONS = readdirSync(join(REPO_DIR, ACTIONS_DIR)).filter((n) => existsSync(join(REPO_DIR, ACTIONS_DIR, n, "action.yml")));
const actionScript = (name) => readWorkflow(`${ACTIONS_DIR}${name}/run.sh`);
const actionYml = (name) => readWorkflow(`${ACTIONS_DIR}${name}/action.yml`);
// Where a script finds actions/lib/ when a test runs it from stdin, as the runner sets it.
const actionPath = (name) => join(REPO_DIR, ACTIONS_DIR, name);
// Trim HERE, once, rather than at each call site. Every check below anchors on `^Bash\(`, so
// a single space after a comma in the YAML turns each rule into " Bash(...)" and every one of
// those anchors silently stops matching — the interpreter ban then goes green on `Bash(node:*)`
// itself. Verified: reformatting the list with ", " separators and adding that rule left the
// suite at 83 passed / 0 failed before this trim.
const allowedTools = (src) => {
  const m = src.match(/--allowedTools "([^"]*)"/);
  assert.ok(m, "no --allowedTools in the workflow");
  return m[1].split(",").map((r) => r.trim()).filter(Boolean);
};

const TAG_WORKFLOW = ".github/workflows/tag.yml";
// The `prompt:` literal block ONLY. Scoping matters: the sensitive-path list also appears in
// the warning step's `sensitive=` line, so an assertion run over the whole file is satisfied by
// the shell step and would pass with the prompt gutted. Caught by review on #101 — the original
// mutation test used a global substitution, which changed both copies of each literal and so
// failed for the wrong reason.
const promptBlock = (src) => {
  const m = src.match(/^ {10}prompt: \|\n((?: {12}.*\n| *\n)*)/m);
  assert.ok(m, "no prompt: block in the workflow");
  return m[1];
};
// The group is a folded scalar, so where its clauses sit on the line is not the invariant.
const collapsed = (block) => block.replace(/\s+/g, " ");

// Typing "@claude" in a comment is meant to be the ONLY way in. The caller's triggers are
// pinned in callers.test.mjs; the job `if` that admits a comment lives here.
test("the Claude tag workflow runs only for a comment that says @claude", () => {
  const src = readWorkflow(TAG_WORKFLOW);
  // Both caller events carry the text at the same path, so one check covers both.
  const gate = collapsed(src.match(/^ {4}if: \|\n(?: {6}.*\n)*/m)?.[0] ?? "");
  assert.match(gate, /contains\(github\.event\.comment\.body, '@claude'\)/, "no @claude gate");
  // The action posts as fixdings[bot], so without this it re-fires on its own output.
  assert.match(gate, /github\.actor != 'fixdings\[bot\]'/, "no self-trigger guard");
  // Dead config that still claims a behaviour the triggers no longer support.
  assert.doesNotMatch(src, /label_trigger:/, "label_trigger outlived the label triggers");
});

// A draft spends no round. The caller's `ready_for_review` trigger starts round 1 instead.
test("the review, CI and the release check skip a draft PR", () => {
  const skip = /^ {4}if: \$\{\{ !github\.event\.pull_request\.draft \}\}$/m;
  for (const wf of [REVIEW_WF, ".github/workflows/ci.yml", ".github/workflows/release-check.yml"]) {
    const src = readWorkflow(wf);
    assert.match(src, skip, `${wf} runs on a draft`);
    if (wf !== REVIEW_WF) assert.match(src, /^ {4}types: \[.*\bready_for_review\b.*\]$/m, `${wf} never runs once a draft is ready`);
  }
  assert.match(readWorkflow("callers/claude-code-review.yml"), /^ {4}types: \[.*\bready_for_review\b.*\]$/m,
    "the review caller never reviews a draft once it is ready");
});

test("every Claude workflow keeps --allowedTools as the ceiling, out of auto mode", () => {
  // The action defaults to `--permission-mode auto` unless allowed_bots is set
  // (src/modes/permission-mode.ts), and auto lets a classifier run what no rule covers: a tag
  // run pushed with git that way. allowed_bots, or an explicit acceptEdits, keeps it out.
  for (const f of [TAG_WORKFLOW, ".github/workflows/review.yml", ".github/workflows/review-fix.yml"]) {
    const src = readWorkflow(f);
    assert.ok(/^ {10}allowed_bots: "[^"]+"$/m.test(src) || /^ {12}--permission-mode acceptEdits$/m.test(src),
      `${f}: set --permission-mode acceptEdits in claude_args, or the action runs Claude in auto mode`);
    assert.doesNotMatch(src, /^ {12}--permission-mode (?!acceptEdits$)/m, `${f}: only acceptEdits keeps --allowedTools the ceiling`);
  }
});

test("no Claude workflow grants a file tool by its bare name; the writers edit through acceptEdits", () => {
  // A bare `Edit`/`Write` allow rule pre-approves paths OUTSIDE the working directories too
  // (code.claude.com/docs/en/permissions), and the action leaves them off its own list for that
  // reason. acceptEdits approves edits inside the checkout without a rule; agent mode (the
  // fixer) sets no mode of its own, so a writer that drops the rules must set it.
  for (const f of [TAG_WORKFLOW, ".github/workflows/review.yml", ".github/workflows/review-fix.yml"]) {
    for (const bare of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) {
      assert.ok(!allowedTools(readWorkflow(f)).includes(bare), `${f}: bare ${bare} reaches outside the checkout`);
    }
  }
  for (const f of [TAG_WORKFLOW, ".github/workflows/review-fix.yml"]) {
    assert.match(readWorkflow(f), /^ {12}--permission-mode acceptEdits$/m, `${f}: edits the checkout, so it needs acceptEdits`);
  }
});

test("the tag job's own token is read-only", () => {
  // Claude commits, comments and opens PRs with the fixdings app token; the checkout credential
  // left in git config holds github.token, which is what PR #16's run pushed with.
  const job = readWorkflow(TAG_WORKFLOW).match(/^ {4}permissions:\n((?: {6}.+\n)+)/m);
  assert.ok(job, "no job permissions in the tag workflow");
  assert.match(job[1], /^ {6}contents: read$/m, "the tag job's github.token must not write contents");
  assert.doesNotMatch(job[1], /^ {6}[\w-]+: write$/m, "nothing on the tag job's github.token may be write");
});

// A mint step's scopes, by its `id`: the token's only scopes, since an app token is not bounded by
// the job's `permissions:`. Either create-github-app-token's `permission-*` inputs or
// actions/app-token's `permissions` block (REST names, `pull_requests`), read in the former's names.
const mintPermissions = (src, id = "app") => {
  const step = src.match(new RegExp(`^ {8}id: ${id}\\n {8}uses: (actions/create-github-app-token@v\\d+|\\./\\.fixdings-actions/actions/app-token)\\n {8}with:\\n((?: {10}.+\\n)+)`, "m"));
  assert.ok(step, `no mint step with id ${id}`);
  const lines = step[1].startsWith("./")
    ? [...step[2].matchAll(/^ {12}([a-z_]+): (\w+)$/gm)].map((m) => [m[1].replaceAll("_", "-"), m[2]])
    : [...step[2].matchAll(/^ {10}permission-([\w-]+): (\w+)$/gm)].map((m) => [m[1], m[2]]);
  return Object.fromEntries(lines);
};

// Every workflow but the gate acts as the fixdings app: its client ID comes in as an input, its
// key as a required secret, and each job mints a token narrowed to what that job does.
test("each Claude workflow mints its own fixdings app token, narrowed per job", () => {
  const expected = {
    "tag.yml": { actions: "read", checks: "read", contents: "write", issues: "write", "pull-requests": "write", statuses: "read", workflows: "write" },
    "review.yml": { actions: "read", checks: "read", contents: "read", issues: "write", "pull-requests": "write", statuses: "read" },
    "review-fix.yml": { actions: "read", contents: "write", issues: "write", "pull-requests": "write" },
    "followups.yml": { actions: "read", contents: "read", issues: "write", "pull-requests": "write" },
    "dependabot-failures.yml": { actions: "read", contents: "read", issues: "write", "pull-requests": "write" },
  };
  for (const [name, perms] of Object.entries(expected)) {
    const src = readWorkflow(`.github/workflows/${name}`);
    assert.deepEqual(mintPermissions(src), perms, `${name}: the app token's scopes`);
    assert.match(src, /^ {10}client-id: \$\{\{ inputs\.app-client-id \}\}$/m, `${name}: the client ID is the caller's input`);
    assert.match(src, /^ {10}private-key: \$\{\{ secrets\.FIXDINGS_APP_PRIVATE_KEY \}\}$/m, `${name}: the fixdings app's key`);
    assert.doesNotMatch(src, /id-token: write/, `${name}: no OIDC exchange, so no id-token`);
  }
  // Claude acts with that token, and commits as the app's bot user rather than claude[bot].
  for (const name of ["tag.yml", "review.yml", "review-fix.yml"]) {
    assert.match(readWorkflow(`.github/workflows/${name}`), /^ {10}github_token: \$\{\{ steps\.app\.outputs\.token \}\}$/m, `${name}: Claude gets the app token`);
  }
  for (const name of ["tag.yml", "review-fix.yml"]) {
    const src = readWorkflow(`.github/workflows/${name}`);
    assert.match(src, /^ {10}bot_id: \$\{\{ steps\.app\.outputs\.bot-id \}\}$/m, `${name}: commits need the app's bot id`);
    assert.match(src, /^ {10}bot_name: \$\{\{ steps\.app\.outputs\.app-slug \}\}\[bot\]$/m, `${name}: commits need the app's bot name`);
  }
});

// A step after the review has run the PR's own code may hold a token, never the private key: that
// code can write $GITHUB_ENV (NODE_OPTIONS) or rewrite a cached action, and so run inside a later
// Node action. create-github-app-token's post step is handed `private-key` at the job's end, so a
// job that runs Claude mints with actions/app-token (no post step) and revokes the token itself.
test("no step after Claude receives the app's private key", () => {
  for (const name of ["tag.yml", "review.yml", "review-fix.yml"]) {
    const src = readWorkflow(`.github/workflows/${name}`);
    const claude = src.indexOf("uses: anthropics/claude-code-action@");
    assert.ok(claude > 0, `${name}: no Claude step`);
    assert.doesNotMatch(src, /uses: actions\/create-github-app-token@/, `${name}: its post step hands the key to a Node process after Claude`);
    assert.ok(src.indexOf("uses: ./.fixdings-actions/actions/app-token") < claude, `${name}: mint with actions/app-token before Claude`);
    assert.ok(!/private-key|PRIVATE_KEY/.test(src.slice(claude)), `${name}: a step after Claude names the key`);
    const revoke = src.match(/^ {6}- name: Revoke the app token\n((?: {8}.+\n)+)/m);
    assert.ok(revoke && src.indexOf(revoke[0]) > claude, `${name}: no revoke step after Claude`);
    assert.match(revoke[1], /^ {8}if: \$\{\{ always\(\) && steps\.app\.outputs\.token != '' \}\}$/m, `${name}: revoke whatever the outcome`);
    assert.match(revoke[1], /gh api -X DELETE installation\/token/, `${name}: revoke the installation token`);
  }
  const action = readFileSync(join(REPO_DIR, "actions/app-token/action.yml"), "utf8");
  assert.match(action, /^ {2}using: composite$/m, "app-token must stay composite: a node action has a post step");
  assert.doesNotMatch(action, /^\s+post:/m, "app-token must have no post step");
});

test("the tag checkout keeps its credentials; the fixer's does not", () => {
  const checkoutBeforeClaude = (f) => {
    const src = readWorkflow(f);
    return [...src.slice(0, src.indexOf("uses: anthropics/claude-code-action@"))
      .matchAll(/uses: actions\/checkout@[^\n]*\n(?: {8}.*\n)*/g)].map(([c]) => c)
      .filter((c) => !/^ {10}path: \.fixdings-actions$/m.test(c));
  };
  // Tag mode's setupBranch runs `git fetch origin` before it puts the App token on origin, so
  // without the checkout's token every run on a private repo fails there.
  for (const c of checkoutBeforeClaude(TAG_WORKFLOW)) {
    assert.doesNotMatch(c, /^ {10}persist-credentials: false$/m,`${TAG_WORKFLOW}: setupBranch fetches with the checkout's token`);
  }
  // Agent mode fetches nothing first, so the fixer leaves no GITHUB_TOKEN for a push to use.
  const fix = checkoutBeforeClaude(".github/workflows/review-fix.yml");
  assert.ok(fix.length > 0, "review-fix.yml: no checkout found before Claude");
  for (const c of fix) assert.match(c, /^ {10}persist-credentials: false$/m, "review-fix.yml: a checkout before Claude must not persist its token");
});

// A called workflow takes no trigger but `workflow_call`, and a workflow-level `concurrency`
// here is evaluated in the CALLER's context, so it would share the caller's group and wait on
// the caller's own run. The caller owns both.
const REUSABLE_DIR = ".github/workflows/";
// Told apart from this repo's own callers by their trigger, not their name.
const REUSABLE = readdirSync(join(REPO_DIR, REUSABLE_DIR))
  .filter((n) => /\.ya?ml$/.test(n) && /^ {2}workflow_call:$/m.test(readWorkflow(REUSABLE_DIR + n)));
test("every reusable workflow is workflow_call only, with no concurrency of its own", () => {
  assert.deepEqual(REUSABLE.sort(), ["auto-merge.yml", "dependabot-failures.yml", "followups.yml", "review-fix.yml", "review.yml", "tag.yml"],
    `expected the six reusable workflows, found ${REUSABLE}`);
  for (const f of REUSABLE) {
    const src = readWorkflow(REUSABLE_DIR + f);
    const on = src.match(/^on:\n(?: .*\n|\n)*/m);
    assert.ok(on, `${f}: no trigger block`);
    assert.deepEqual([...on[0].matchAll(/^ {2}(\w+):$/gm)].map((m) => m[1]), ["workflow_call"], `${f}: unexpected triggers`);
    assert.doesNotMatch(src, /^concurrency:/m, `${f}: concurrency belongs to the caller`);
    assert.doesNotMatch(src, /^run-name:/m, `${f}: run-name belongs to the caller`);
    assert.doesNotMatch(src, /\$\{\{\s*vars\./, `${f}: read a caller variable through an input, not vars`);
  }
});

// A step is its `- name:` line, its body, and the comment lines at the step's own indent
// directly above it.
const stepBlocks = (src) => src.match(/^(?: {6}#.*\n)*^ {6}- name: .*\n(?:(?! {6}- name: | {6}#).*\n)*/gm) ?? [];
const stepWithId = (src, id) => stepBlocks(src).find((s) => new RegExp(`^ {8}id: ${id}$`, "m").test(s));

// A `run:` block is shell, and nothing in YAML or in the review flow ever parses it — a broken
// one surfaces as a red job on some future PR, not here. It bites for real: the verify step
// embeds a jq program as ONE single-quoted word, and a single apostrophe in a jq comment inside
// it ("this run's comments") ends that word mid-filter. `bash -n` on the dedented block catches
// exactly that (`unexpected EOF while looking for matching ')'`), and it costs one spawn.
// Dedent to column 0 first: a `run: |` body is indented, and leading whitespace is the one thing
// a shell does not care about, so the block is valid shell either way — but a heredoc terminator
// is NOT, which is why the indentation has to come off rather than being left for bash to judge.
const RUN_BLOCK_INDENT = 10; // `        run: |` sits at 8, so its body starts at 10.
const runBlocks = (src) => {
  const out = [];
  let cur = null;
  for (const line of src.split("\n")) {
    if (/^\s*run: \|\s*$/.test(line)) {
      cur = [];
      out.push(cur);
    } else if (cur) {
      if (line.trim() === "") cur.push("");
      else if (line.startsWith(" ".repeat(RUN_BLOCK_INDENT))) cur.push(line.slice(RUN_BLOCK_INDENT));
      else cur = null; // dedent ends the block
    }
  }
  return out.map((b) => b.join("\n") + "\n");
};

// GitHub parses `${{` ANYWHERE in a value — a shell comment inside `run:` included — and one it
// cannot parse rejects the whole file, so the workflow never runs at all ("workflow file issue").
// `bash -n` above cannot see it: to bash it is a comment. A comment quoting an empty `${{ }}`
// kept claude-review-fix.yml dead from the day it merged (issue #471's live walk). Every file in
// the directory, not WORKFLOWS: that list leaves out the gate and the fixer. Empty only — an
// expression may legitimately span lines inside a folded scalar (claude.yml's concurrency group).
test("no workflow holds an empty expression, which GitHub rejects", () => {
  let files = 0;
  const yamls = [
    ...readdirSync(join(REPO_DIR, REUSABLE_DIR)).filter((n) => /\.ya?ml$/.test(n)).map((n) => REUSABLE_DIR + n),
    ...ACTIONS.map((a) => `${ACTIONS_DIR}${a}/action.yml`),
    ...readdirSync(join(REPO_DIR, "callers")).filter((n) => /\.ya?ml$/.test(n)).map((n) => `callers/${n}`),
  ];
  for (const f of yamls) {
    for (const [i, line] of readWorkflow(f).split("\n").entries()) {
      assert.doesNotMatch(line, /\$\{\{\s*\}\}/, `${f}:${i + 1}: an empty expression — GitHub rejects the whole file:\n    ${line.trim()}`);
    }
    files++;
  }
  assert.ok(files >= 4 + ACTIONS.length, `expected the workflow and action files, found ${files}`);
});

// A plain (unquoted) scalar may not contain `: ` — YAML reads it as a nested mapping and the
// runner refuses the whole file ("Mapping values are not allowed in this context"). An output
// description quoting `VERDICT: CLEAN` killed review-verify for every caller on v2 (#32). The
// suite has no YAML parser, so check the one-line plain values directly, skipping block-scalar
// bodies (`run: |`, `prompt: |`), which may hold anything.
test("no one-line plain scalar holds `: `, which GitHub rejects", () => {
  const files = [
    ...readdirSync(join(REPO_DIR, REUSABLE_DIR)).filter((n) => /\.ya?ml$/.test(n)).map((n) => REUSABLE_DIR + n),
    ...ACTIONS.map((a) => `${ACTIONS_DIR}${a}/action.yml`),
    ...readdirSync(join(REPO_DIR, "callers")).filter((n) => /\.ya?ml$/.test(n)).map((n) => `callers/${n}`),
  ];
  for (const f of files) {
    let blockIndent = -1; // indent of the key that opened a block scalar; its body is deeper
    for (const [i, line] of readWorkflow(f).split("\n").entries()) {
      const indent = line.search(/\S/);
      if (blockIndent >= 0) {
        if (indent === -1 || indent > blockIndent) continue;
        blockIndent = -1;
      }
      const m = line.match(/^(\s*(?:- )?)[\w.-]+:\s+(.*)$/);
      if (!m) continue;
      const value = m[2];
      if (/^[|>][-+]?\d*\s*(#.*)?$/.test(value)) {
        blockIndent = indent;
        continue;
      }
      if (/^['"[{&*!#]/.test(value)) continue;
      assert.doesNotMatch(value, /:\s/, `${f}:${i + 1}: an unquoted value holding \`: \` — GitHub rejects the whole file:\n    ${line.trim()}`);
    }
  }
});

test("every action script and workflow `run:` block is valid shell", () => {
  let checked = 0;
  const shells = [
    ...ACTIONS.map((a) => [`${ACTIONS_DIR}${a}/run.sh`, actionScript(a)]),
    ...readdirSync(join(REPO_DIR, ACTIONS_DIR, "lib")).map((f) => [`${ACTIONS_DIR}lib/${f}`, readWorkflow(`${ACTIONS_DIR}lib/${f}`)]),
    ...REUSABLE.flatMap((f) => runBlocks(readWorkflow(REUSABLE_DIR + f)).map((b, i) => [`${f} run block #${i + 1}`, b])),
  ];
  for (const [where, src] of shells) {
    const r = spawnSync("bash", ["-n"], { input: src, encoding: "utf8" });
    assert.equal(r.status, 0, `${where} is not valid shell\n${r.stderr}`);
    checked++;
  }
  // Or a change to the layout silently reduces this to a test of nothing.
  assert.ok(checked >= ACTIONS.length + 1, `expected every action script and the fixer's run block, found ${checked}`);
});

// The review and the fixer hand Claude a workspace holding the actions checkout too; excluding it
// keeps Grep, Glob and `git status` on the PR alone. Before Claude runs, or it sees the checkout.
test("the review and the fixer hide the actions checkout from git before Claude runs", () => {
  for (const f of ["review.yml", "review-fix.yml"]) {
    const steps = stepBlocks(readWorkflow(REUSABLE_DIR + f));
    const exclude = steps.findIndex((s) => /^ {8}run: echo "\/\.fixdings-actions\/" >> \.git\/info\/exclude$/m.test(s));
    const claude = steps.findIndex((s) => /uses: anthropics\/claude-code-action@/.test(s));
    assert.notEqual(exclude, -1, `${f}: no step adds /.fixdings-actions/ to .git/info/exclude`);
    assert.notEqual(claude, -1, `${f}: no Claude step found — its spelling changed`);
    assert.ok(exclude < claude, `${f}: the exclude must be written before Claude runs`);
  }
});

// The scripts behind the reusable workflows live in actions/<name>/, and a workflow reaches them
// through a checkout of THIS repo at `job.workflow_sha`: the commit of the called workflow, so a
// caller pinned to any tag runs the scripts that shipped with it. Every action is used, every use
// names an action that exists, and the checkout follows any checkout of the PR, which would
// empty the workspace and the actions with it. After Claude has run — with Edit/Write, or the
// PR's own tests — the workspace copy is not trusted: an action runs only from a checkout made
// after that step, into a directory deleted first so nothing planted in its .git/ runs.
test("every reusable workflow runs its own actions, checked out at its own commit", () => {
  const used = new Set();
  for (const f of REUSABLE) {
    const steps = stepBlocks(readWorkflow(REUSABLE_DIR + f));
    const isTools = (s) => /repository: \$\{\{ job\.workflow_repository \}\}\n\s*ref: \$\{\{ job\.workflow_sha \}\}\n\s*path: \.fixdings-actions\n/.test(s);
    const isPr = (s) => /uses: actions\/checkout@/.test(s) && !isTools(s);
    const isRemove = (s) => /^ {8}run: rm -rf \.fixdings-actions$/m.test(s);
    const claude = steps.findIndex((s) => /uses: anthropics\/claude-code-action@/.test(s));
    for (const [i, s] of steps.entries()) {
      const m = s.match(/uses: \.\/\.fixdings-actions\/actions\/([\w-]+)\n/);
      if (!m) continue;
      used.add(m[1]);
      assert.ok(ACTIONS.includes(m[1]), `${f}: ${m[1]} is not an action under ${ACTIONS_DIR}`);
      const lastTools = steps.slice(0, i).findLastIndex(isTools);
      const lastPr = steps.slice(0, i).findLastIndex(isPr);
      assert.ok(lastTools > lastPr, `${f}: ${m[1]} runs without the actions checked out after the PR's own checkout`);
      if (claude !== -1 && i > claude) {
        assert.ok(lastTools > claude, `${f}: ${m[1]} runs after Claude from a checkout Claude could rewrite`);
        assert.ok(isRemove(steps[lastTools - 1]), `${f}: the checkout before ${m[1]} must follow \`rm -rf .fixdings-actions\``);
        // It must run whenever the action does: the same `if`, or one that runs on anything but a
        // cancel (a `failure()` step's included).
        const cond = (step) => step.match(/^ {8}if: (.*)$/m)?.[1];
        assert.equal(cond(steps[lastTools - 1]), cond(steps[lastTools]), `${f}: the removal and the fresh checkout run together`);
        assert.ok([cond(s), "${{ !cancelled() }}"].includes(cond(steps[lastTools])),
          `${f}: the fresh checkout must run whenever ${m[1]} does`);
      }
    }
    for (const s of steps.filter(isTools)) {
      assert.match(s, /sparse-checkout: actions\/\n\s*sparse-checkout-cone-mode: false\n/, `${f}: the actions checkout must hold actions/ only`);
      assert.match(s, /persist-credentials: false/, `${f}: nothing pushes from the actions checkout`);
    }
  }
  assert.deepEqual([...used].sort(), [...ACTIONS].sort(), "every action under actions/ is used by a workflow");
  for (const a of ACTIONS) {
    assert.match(readWorkflow(`${ACTIONS_DIR}${a}/action.yml`), /^ {4}- (?:id: run\n {6})?shell: bash\n[\s\S]*^ {6}run: bash "\$GITHUB_ACTION_PATH\/run\.sh"$/m,
      `${a}: the action must run its run.sh under bash`);
    const script = actionScript(a);
    assert.match(script, /^set -eo pipefail$/m, `${a}: a script run as a file gets no -e or pipefail from the runner`);
    assert.doesNotMatch(script, /\$\{\{/, `${a}: values reach the script through env, never an expression`);
  }
});

// `use_sticky_comment` delivers every round through ONE comment, so each round overwrites the
// last and only the final review is readable afterwards — measured on #56/#57, 10 of 12 reviews
// were unrecoverable from the API (issue #70). Its default is false and `track_progress` opens a
// tracking comment per run either way, so the record costs nothing but comment volume. A commit
// that copies one workflow over another is how it came in; this is what stops it coming back.
// `track_progress` is the other half of the same invariant, so it is pinned in the same test:
// with sticky gone it is the ONLY thing that opens a per-run comment, and *Verify the review
// actually completed* hard-fails when it finds no checklist. Drop it and every round reports
// UNREVIEWED, which sends the caller into a re-run loop that can never clear.
test("no Claude workflow turns on the sticky comment, and all keep track_progress", () => {
  for (const wf of WORKFLOWS) {
    const src = readWorkflow(wf);
    assert.doesNotMatch(
      src,
      /^\s*use_sticky_comment:/m,
      `${wf}: a sticky comment erases every review round but the last`,
    );
    assert.match(
      src,
      /^\s*track_progress: true$/m,
      `${wf}: without track_progress a round leaves no comment to read back`,
    );
  }
});

// The workflow allowlists are the other place rules are hand-typed, so they get the same
// shape check. Nothing there has an interior `*` today; this keeps it that way.
test("no Claude workflow allowlist pins a `:*` tail after an earlier `*`", () => {
  for (const wf of WORKFLOWS) {
    for (const rule of allowedTools(readWorkflow(wf))) {
      assert.ok(!shorthandAfterGlob(rule), `${wf}: ${rule} matches no command`);
    }
  }
});

// An ALLOWLIST, after the blocklist version was under-inclusive three times: it missed every
// space-form rule, then the no-space spelling (`Bash(node*)`, which grants `node -e` and takes
// `nodemon` with it), then every runner that is not npm or yarn — `pnpm`, `bun`, `deno`, `tsx`,
// `uv`. Each round added names to a list of things to fear, which is an enumeration with no
// end; the set of programs we intend to grant is small, known, and changes about once a year.
//
// So: a wildcard rule must name a command from this set, or the test fails and a human decides.
// A new runner now fails CLOSED. Adding a name here is the deliberate act it should be.
const REVIEWED_SAFE = new Set(["gh", "git", "cat", "diff", "grep", "ls", "printf", "wc", "npm", "yarn"]);

// A rule with no `*` matches exactly one command string and cannot become a shell, so
// `Bash(node tests/all.mjs)` is fine however much it looks like an interpreter grant. Keeping
// that in the predicate, not in the caller's filter, is what lets the name be read literally.
// Bash rules only. A tool grant (`Read`, `mcp__github_ci__*`) names no program and is governed
// by the token and the MCP server, not by this list — folding them in made the check fail on
// `mcp__github_ci__*` with an empty command word.
const commandWord = (rule) => rule.match(/^Bash\(([^\s:)*]+)/)?.[1] ?? "";
const grantsUnreviewedProgram = (rule) =>
  rule.startsWith("Bash(") && rule.includes("*") && !REVIEWED_SAFE.has(commandWord(rule));

// Being on REVIEWED_SAFE is not enough for a program that dispatches to a subcommand: there,
// a `*` standing in for the subcommand also stands in for every option BEFORE it. The docs'
// own example is `Bash(git * main)` — the `*` admits `-c`, "which makes git run a program you
// name" — and `Bash(gh *)` reaches `gh api`, which mutates with no `-X` to match on and so
// walks past the gh-api guard entirely. Both passed the allowlist, since their command word
// is reviewed; what they lack is a subcommand in the literal prefix.
//
// Not every reviewed program needs this: `cat`, `ls`, `grep`, `printf`, `wc` and `diff` take
// no subcommand, so `Bash(cat:*)` is the whole grant and pinning more would be nonsense.
const DISPATCHERS = new Set(["git", "gh", "npm", "yarn"]);
const literalPrefix = (rule) => rule.replace(/^Bash\(/, "").split("*")[0];
const wildcardBeforeSubcommand = (rule) =>
  rule.startsWith("Bash(") &&
  rule.includes("*") &&
  DISPATCHERS.has(commandWord(rule)) &&
  // `:` is the space-form delimiter, so `Bash(git diff:*)` has the prefix "git diff:".
  literalPrefix(rule).trimEnd().replace(/:$/, "") === commandWord(rule);

// The single exemption to the interpreter ban: a rule whose literal prefix — the only part of
// a rule that constrains anything — is exactly this directory.
const PATH_PINNED = "node tests/";
const pathPinned = (rule) => rule.replace(/^Bash\(/, "").split("*")[0] === PATH_PINNED;

// The check is only as good as its list, and the workflows grant too few shapes to exercise
// it. Feed it the spellings directly. The interpreters below were uncaught across review
// rounds 4 and 5 under the blocklist; the runners are what finally made the allowlist the
// right shape, since the point is that NOTHING unlisted gets through, not that these
// particular names are feared.
test("only a reviewed command may carry a wildcard", () => {
  for (const rule of [
    "Bash(node:*)",
    "Bash(node *)",
    "Bash(node*)", // no space: also matches `nodemon`, and grants `node -e`
    "Bash(sh*)",
    "Bash(python3*)",
    "Bash(bash -c*)",
    "Bash(find:*)",
    "Bash(xargs *)",
    "Bash(pnpm *)", // the runners a blocklist of npm|yarn never saw
    "Bash(bun run*)",
    "Bash(deno run*)",
    "Bash(tsx *)",
    "Bash(uv run*)",
    "Bash(nodemon:*)", // not `node`, still an arbitrary program
  ]) {
    assert.ok(grantsUnreviewedProgram(rule), `${rule} runs an unreviewed program but is not flagged`);
  }
  for (const rule of [
    "Bash(npm test*)", // bounded by its literal prefix — checked separately below
    "Bash(git diff:*)",
    "Bash(gh pr view:*)",
    "Bash(node tests/all.mjs)", // no wildcard at all
  ]) {
    assert.ok(!grantsUnreviewedProgram(rule), `${rule} is a reviewed grant, but is flagged`);
  }
});

// A reviewed program is not automatically a bounded grant. These all passed the allowlist —
// their command word is on it — and reach every subcommand of a dispatcher anyway.
test("a wildcard may not stand in for a dispatcher's subcommand", () => {
  for (const rule of [
    "Bash(git *)",
    "Bash(git * main)", // the docs' own example: the `*` admits `-c <prog>`
    "Bash(git:*)",
    "Bash(gh *)", // reaches `gh api`, which mutates with no `-X` to match on
    "Bash(gh:*)",
    "Bash(npm *)",
    "Bash(yarn *)",
  ]) {
    assert.ok(wildcardBeforeSubcommand(rule), `${rule} reaches every subcommand but is not flagged`);
  }
  for (const rule of [
    "Bash(git diff:*)", // subcommand pinned in the literal prefix
    "Bash(gh pr view:*)",
    "Bash(npm test*)",
    "Bash(cat:*)", // takes no subcommand — the grant is the whole command
    "Bash(ls:*)",
    "Bash(grep:*)",
    "Bash(node tests/*)", // not a dispatcher; governed by pathPinned
  ]) {
    assert.ok(!wildcardBeforeSubcommand(rule), `${rule} pins its subcommand, but is flagged`);
  }
});

// Every check in this file anchors on `^Bash\(`, so whitespace in the parsed list is not a
// cosmetic detail — it decides whether the checks run at all. Pin the parser, not just its
// callers, because a formatting change to the YAML is exactly what would slip past review.
test("allowedTools yields bare rules, whatever spacing the YAML uses", () => {
  const spaced = 'x --allowedTools "Bash(node:*), Bash(gh pr view:*) ,Bash(ls:*)" y';
  assert.deepEqual(allowedTools(spaced), ["Bash(node:*)", "Bash(gh pr view:*)", "Bash(ls:*)"]);
  // Untrimmed, this one would read as " Bash(node:*)" and every `^Bash\(` check would miss it.
  assert.ok(allowedTools(spaced).every((r) => r === r.trim() && r.startsWith("Bash(")));
});

// An exemption nobody probes is how a ban rots into a formality, so pin its edges directly
// rather than only through whatever the workflows happen to grant today.
test("the interpreter-ban exemption admits tests/ and nothing else", () => {
  for (const rule of ["Bash(node tests/*)", "Bash(node tests/**/*.*js)"]) {
    assert.ok(pathPinned(rule), `${rule} should be exempt — its literal prefix is "${PATH_PINNED}"`);
  }
  for (const rule of [
    "Bash(node src/*)", // a different directory is a different grant
    "Bash(node *)", // any file anywhere
    "Bash(node:*)", // permits `node -e`
    "Bash(node tests*)", // no slash: also matches `node testsfoo`
    "Bash(node test/*)", // singular, not this repo's directory
    "Bash(find:*)", // the historical regression
    "Bash(bash -c*)",
  ]) {
    assert.ok(!pathPinned(rule), `${rule} must NOT be exempt from the interpreter ban`);
  }
});

// A CI job holding the repo and a token is only as narrow as its narrowest rule. Every
// entry here was in one of these files at some point: `Bash(gh api:*)` is an arbitrary
// write (`gh api -X DELETE .../git/refs/heads/main` matches, and `*` cannot exclude `-X`),
// and `Bash(find:*)` is an arbitrary shell (`find . -exec sh -c`). Both arrived by a
// widening commit that copied one allowlist over another, which is exactly the drift a
// test catches and a review round may not.
//
// NOTE the name: this proves no rule is an UNBOUNDED shell, not that nothing can execute.
// A rule with no `*` matches one command string and cannot become `node -e`, which is why
// rules without a wildcard are skipped below.
// `Bash(npm test*)` runs whatever `scripts.test` says in the PR's own package.json and is
// deliberately allowed (see the review workflow) — what bounds it is the job's trigger, not
// this list: a fork PR gets no secrets, so the action never starts. Read that as an accepted
// exception, not as something the regexes below catch.
test("no Claude workflow grants a wildcard rule for an unreviewed program", () => {
  // ONE exemption, and it is a directory, not a shape. Only the text before a rule's first
  // `*` constrains anything (see the `*`-is-a-trap bullet in CLAUDE.md), so that prefix IS the
  // boundary — which is why the check below compares it literally instead of pattern-matching
  // the operand. `Bash(node tests/*)` is bounded by `node tests/`; `Bash(node tests/**/*.*js)`
  // has the SAME prefix and is therefore the same grant wearing a costume, and `Bash(node
  // src/*)` is a different grant and stays banned.
  //
  // What the exemption buys: the reviewer can run one topic file (`node tests/rm-guard.test.mjs`)
  // instead of only the whole suite. What it costs, stated plainly: any file a PR places under
  // tests/ becomes runnable, and `node tests/../../x.js` starts with the prefix too. Neither is
  // new exposure — `Bash(npm test*)` already runs whatever the PR's own `scripts.test` says —
  // but this is the second grant with that property, not a free one.
  //
  // A flag before the path does NOT get in: `node -r ./evil.cjs tests/all.mjs` does not start
  // with `node tests/`, which is what separates this from `Bash(node *)`.
  for (const wf of WORKFLOWS) {
    // A rule with no `*` matches exactly one command string and cannot be turned into a
    // shell, which is why `Bash(node tests/all.mjs)` is fine and `Bash(node:*)` is not.
    for (const rule of allowedTools(readWorkflow(wf)).filter((r) => r.includes("*"))) {
      // The one interpreter grant is the review's (claude-code-action.md): elsewhere it is banned.
      if (pathPinned(rule) && wf === REVIEW_WF) continue;
      assert.ok(
        !grantsUnreviewedProgram(rule),
        `${wf} grants ${rule} — "${commandWord(rule)}" is not in REVIEWED_SAFE, so this rule can run ` +
          "an unreviewed program. Add it there deliberately, or narrow the rule.",
      );
      assert.ok(
        !wildcardBeforeSubcommand(rule),
        `${wf} grants ${rule} — its \`*\` stands in for "${commandWord(rule)}"'s subcommand AND the ` +
          "options before it, so it reaches every subcommand (and `git -c <prog>` / `gh api`). " +
          "Pin the subcommand in the literal prefix.",
      );
    }
  }
  // The script-runner grants exist so a reviewer can actually run the suite it is reviewing.
  // They are bounded by their literal prefix and nothing else, so the prefix must still pin a
  // test script: `Bash(npm test*)` runs `scripts.test`, but `Bash(npm *test*)` has the prefix
  // `npm ` and would match `npm run deploy --flag=test` — the tail after a `*` is satisfiable
  // by an argument. Same trap as the `gh api` rule below, in script-runner form.
  for (const wf of WORKFLOWS) {
    for (const rule of allowedTools(readWorkflow(wf)).filter((r) => /^Bash\((npm|yarn)\b/.test(r))) {
      const literal = rule.replace(/^Bash\(/, "").split("*")[0];
      assert.ok(
        /^(npm|yarn)( run)? test/.test(literal),
        `${wf} grants ${rule} — its literal prefix "${literal}" does not pin a test script`,
      );
    }
  }
  // `Bash(gh api:*)` is an arbitrary write via the API, whatever else the rule pins.
  for (const wf of WORKFLOWS) {
    for (const rule of allowedTools(readWorkflow(wf))) {
      assert.ok(!/^Bash\(gh api\b/.test(rule), `${wf} grants ${rule} — an arbitrary write via the API`);
    }
  }
});

// claude-code-action does NOT use github.token: it takes the fixdings app token as
// `github_token` (src/github/token.ts), whose scopes are only the mint step's `permission-*`
// inputs. So the job's `permissions:` block cannot hold a reviewer to read-only — only
// `permission-contents: read` there can, and without it the allowlist is the sole thing between
// an injected instruction in the diff and a commit. `actions: read` in `additional_permissions`
// must survive alongside it or mcp__github_ci__* goes away.
test("the review workflow mints Claude's token without contents: write", () => {
  const src = readWorkflow(".github/workflows/review.yml");
  assert.equal(mintPermissions(src).contents, "read", "the reviewer would hold contents: write");
  const m = src.match(/additional_permissions: \|\n((?: {12}[\w-]+:[^\n]*\n)+)/);
  assert.ok(m, "no additional_permissions block in the review workflow");
  assert.match(m[1], /^ {12}actions: read$/m, "dropping this loses mcp__github_ci__*");
});

// A Dependabot PR's run has dependabot[bot] as actor and author; the action refuses a bot not in
// `allowed_bots`, so without it every Dependabot PR's review fails before Claude starts. A PR a
// workflow opened with GITHUB_TOKEN has github-actions[bot] the same way, Claude's PRs and the
// fixer's pushes have fixdings[bot], and a release workflow's PR has fixdings-releaser[bot] as
// author. The list stays explicit: `*` would admit any App that can
// open a PR.
test("the review admits Claude, Dependabot, GitHub Actions and the fixdings apps, and no other bot", () => {
  const bots = readWorkflow(".github/workflows/review.yml").match(/^ +allowed_bots: "([^"]*)"$/m)?.[1];
  assert.deepEqual(bots?.split(",").sort(), ["dependabot[bot]", "fixdings-releaser[bot]", "fixdings[bot]", "github-actions[bot]"], `allowed_bots: ${bots}`);
});

// The allowlist is a ceiling, and a tool the prompt asks for but cannot get is not an error:
// headless denies it and the reviewer silently skips that ground. These are the calls the five
// review dimensions in the prompt name — gh pr list / gh pr view / gh search for comments on
// earlier PRs touching these files, git blame for history — so losing one degrades the review
// without failing the job. (They were first written down for the `code-review` plugin, whose
// frontmatter declared the same set; the plugin is gone and the requirement outlived it.)
// The reviewer REPORTS: it must hold no tool that writes. Two of those absences are asserted
// by the prompt itself — "no inline-comment tool is granted at all", and the rule against a
// second comment — so a re-grant makes the prompt lie while every other test stays green. The
// hazard is concrete: these two workflows are maintained as a hand-copied pair, and claude.yml's
// list BEGINS with the inline-comment tool, which is one careless paste away.
test("the reviewer holds no tool that writes to the PR", () => {
  const rules = allowedTools(readWorkflow(".github/workflows/review.yml"));
  for (const banned of [
    "mcp__github_inline_comment__create_inline_comment", // committable suggestions: claude.yml only
    "Bash(gh pr comment:*)",                             // a second comment the verify step cannot see
  ]) {
    assert.ok(!rules.includes(banned),
      `the review prompt promises ${banned} is not granted, but the allowlist grants it`);
  }
  // The other half of the pair keeps it, deliberately — that is where a blocked edit goes back.
  const tag = allowedTools(readWorkflow(".github/workflows/tag.yml"));
  assert.ok(tag.includes("mcp__github_inline_comment__create_inline_comment"),
    "claude.yml must keep the inline-comment tool: its prompt tells it to post suggestions");
});

test("the review allowlist covers the tools the review dimensions reach for", () => {
  const rules = allowedTools(readWorkflow(".github/workflows/review.yml"));
  for (const needed of [
    "Bash(gh pr view:*)", "Bash(gh pr diff:*)", "Bash(gh pr list:*)",
    "Bash(gh issue view:*)", "Bash(gh issue list:*)", "Bash(gh search:*)", "Bash(git blame:*)",
  ]) {
    assert.ok(rules.includes(needed), `the review prompt asks for ${needed}, but it is not allowed`);
  }
});

// `claude-code-action` deletes .claude/, CLAUDE.md and six other config paths from the PR head
// and restores the BASE branch's versions before Claude starts (restoreConfigFromBase — the PR
// head can instruct the reviewer, so it is untrusted). There is no opt-out input. The reviewer
// therefore reads a tree that is partly base: a path the PR ADDED is absent, one it CHANGED
// reads as the old version. On PR #97 that erased 100% of one round's delta — the round's head
// touched only `.claude/specs/**` — and the reviewer, seeing no change, reported the fix as not
// applied. It also failed a test that reads those files, which two agents spent a round chasing.
//
// The action already preserves the truth at `.claude-pr/<path>`; nothing was telling the
// reviewer it existed. That is what these assertions pin. Issue #98 has the run logs.
//
// THE LIMIT OF THIS TEST, stated because it is easy to over-read: it checks the instruction is
// PRESENT, never that it is TRUE. If the action renames `.claude-pr/` or changes which paths it
// restores, this stays green while the reviewer is misled exactly as before. Re-verify against
// the action's `restore-config.ts` when bumping it, not against this test.
// `SENSITIVE_PATHS` in the action's src/github/operations/restore-config.ts, read at main on
// 2026-09-10 and byte-checked against it. One list, shared by both tests below — two hand-kept
// copies is how the prompt and the warning step drift apart, which is the bug the second test
// exists to catch and originally could not.
const RESTORED_PATHS = [".claude", ".mcp.json", ".claude.json", ".gitmodules", ".ripgreprc",
                        "CLAUDE.md", "CLAUDE.local.md", ".husky"];

test("the review prompt tells the reviewer the config paths it sees are the base branch's", () => {
  const src = promptBlock(readWorkflow(".github/workflows/review.yml"));
  assert.ok(
    src.includes(".claude-pr/"),
    "the prompt must name .claude-pr/ — it is where the action preserves the PR's real versions",
  );
  // The list is the reviewer's map of what not to trust; a path missing here is one it will
  // judge from a base-branch file believing it is the PR's.
  for (const p of RESTORED_PATHS) {
    // The prompt writes the directory with its trailing slash; the shell list matches on the
    // bare name plus a separator, so the two spellings differ for exactly this one entry.
    const spelled = p === ".claude" ? ".claude/" : p;
    assert.ok(src.includes(spelled), `the restored path ${spelled} is not named in the prompt`);
  }
  // `.claude-pr/` is a dot-directory AND the action adds it to `.git/info/exclude`
  // (`ensureClaudePrExcludedFromGit`). Ripgrep-backed Grep/Glob skip hidden and ignored paths,
  // so a reviewer told only "check .claude-pr/" sweeps it, gets zero hits, and concludes the
  // snapshot does not exist — back at the #98 wrong answer by a new route. Naming a route that
  // actually reads it is the difference between the instruction working and looking like it does.
  assert.match(src, /ls -aR \.claude-pr/,
    "the prompt must name a RECURSIVE route into .claude-pr/ — Grep and Glob skip it entirely, and a plain `ls -a` shows only the top-level entry because the snapshot mirrors nested paths");
  // The restore only snapshots paths that still exist in the head, so a DELETED path has no
  // `.claude-pr/` entry at all and reads as still present. Without this the reviewer either
  // reports the deletion as not applied or reviews the resurrected file.
  assert.match(src, /DELETED/,
    "the prompt covers ADDED and CHANGED but must also cover DELETED, which has no snapshot");
  // Each cause pairs with ONE git status state, and an earlier revision listed the states in a
  // different order from the causes — so a reviewer reading positionally got ADDED->modified and
  // CHANGED->deleted, the opposite of the truth for the two commonest cases. Pin the pairs.
  // Collapse first: the pair can straddle a YAML line wrap ("shows as\n            MODIFIED"),
  // and a literal-space pattern then silently fails on exactly one of the three.
  const flat = collapsed(src);
  for (const [cause, state] of [["ADDED", "DELETED"], ["CHANGED", "MODIFIED"], ["DELETED", "UNTRACKED"]]) {
    assert.match(flat, new RegExp(`${cause}[^.;]*?shows as ${state}`),
      `the prompt must pair ${cause} with git status ${state} in the same clause, not in a separate list`);
  }
});

// The DELETED route needs a base sha, and `git rev-parse`/`git merge-base` are not in
// --allowedTools — so if the prompt does not hand one over, the reviewer reaches the same dead
// end the DELETED guidance exists to remove, one step later.
test("the review prompt supplies the base sha it tells the reviewer to use", () => {
  const src = promptBlock(readWorkflow(".github/workflows/review.yml"));
  assert.match(src, /BASE SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/,
    "the prompt names a base sha route but never supplies the value");
});

// The warning step carries the SAME eight paths in its `sensitive=` shell list, guarded only by
// a "keep in sync" comment while the prompt's copy is pinned above. When the action adds a ninth
// path, the test forces the prompt to be updated and says nothing about the shell list — so the
// warning silently under-reports with nothing red. Derive one from the other instead.
test("the sensitive-path warning step lists exactly the paths the prompt names", () => {
  const src = readWorkflow(".github/workflows/review.yml");
  const m = actionScript("review-sensitive-paths").match(/^sensitive="([^"]*)"/m);
  assert.ok(m, "no `sensitive=` list in the warning step");
  const shell = m[1].split(/\s+/).filter(Boolean).sort();
  const prompt = promptBlock(src);
  // The prompt writes the directory as `.claude/`; the shell list matches on `.claude` plus a
  // `/` separator, so compare on the bare name.
  // BOTH directions. shell-subset-of-prompt alone passes the very drift this test documents:
  // the action adds a ninth path, the prompt is updated (forced by the test above), the shell
  // list is not, and the warning silently under-reports. Verified — that mutation left the
  // suite green until this half was added.
  const inPrompt = (p) => prompt.includes(p === ".claude" ? ".claude/" : p);
  assert.deepEqual(shell.filter(inPrompt), shell,
    `in the shell list but not named in the prompt: ${shell.filter((p) => !inPrompt(p))}`);
  // PARSE the prompt's own path sentence rather than iterating the known set: filtering
  // RESTORED_PATHS can only ever re-check paths we already listed, so a genuinely NEW ninth
  // path added to the prompt slips through — which is precisely the drift being guarded.
  const sentence = prompt.match(/for these paths:([\s\S]*?) are\n/);
  assert.ok(sentence, "the prompt's path sentence changed shape — this test parses it");
  const promptPaths = [...sentence[1].matchAll(/(?:^|[\s,])(\.?[A-Za-z][\w.-]*)/g)]
    .map((m) => m[1].replace(/\/$/, ""))
    .filter((w) => w !== "and");
  const missingFromShell = promptPaths.filter((p) => !shell.includes(p));
  assert.deepEqual(missingFromShell, [],
    `named in the prompt but missing from the warning step's list: ${missingFromShell}`);
  assert.deepEqual(shell, [...RESTORED_PATHS].sort(),
    "the shell list must be exactly the restored set — re-verify against restore-config.ts");
});

// Two independent things made CI's count differ from a local one on #97, and only one was the
// restore. A suite that lints scripts under sh, then repeats for dash and zsh ONLY where
// present, skips on ubuntu-latest (dash but no zsh) and reports fewer tests in CI than a
// local run. A reviewer comparing the two reads that gap as tests that vanished with the diff.
test("the review prompt warns that a CI suite count can be lower than a local one", () => {
  const src = promptBlock(readWorkflow(".github/workflows/review.yml"));
  assert.match(
    src,
    /optional interpreter/,
    "the prompt must explain that interpreter-gated tests skip in CI, or a lower count reads as missing tests",
  );
});

// #609: the reviewer spent a turn on `node --test <file>`, which no rule grants, for a file the
// granted `npm test` already ran. The prompt names the granted runners so it reaches for those.
test("the review prompt names the granted test runners", () => {
  const src = collapsed(promptBlock(readWorkflow(".github/workflows/review.yml")));
  assert.match(src, /Run tests only through the runners your tool list grants/,
    "without it the reviewer tries an ungranted runner and reports the file unrunnable");
  for (const runner of ["`npm test`", "`npm run test…`", "`yarn test`", "`yarn run test…`", "`node tests/<file>`"]) {
    assert.ok(src.includes(runner), `the prompt must name the granted runner ${runner}`);
  }
  assert.match(src, /third-party package it depends on is the runner/,
    "a missing sub-package dependency must not read as the PR's defect");
  assert.match(src, /relative import is still the PR's/,
    "a broken relative import is the PR's defect, not runner noise");
  assert.doesNotMatch(src, /--prefix/, "no runner installs a sub-package's deps, so --prefix fails here");
});

// #607: a tag-mode run retried Edit on `.claude/specs/` after the protected-path refusal. No
// allow rule or hook lifts it (probed on CLI 2.1.301), so the prompt routes it to the hand-back.
test("the tag-mode prompt sends protected-path edits to the hand-back", () => {
  // The system prompt, not the file: a copy in a YAML comment instructs nothing.
  const src = readWorkflow(".github/workflows/tag.yml").match(/--append-system-prompt "([^"]*)"/)?.[1] ?? "";
  assert.match(src, /PROTECTED PATHS ARE NOT WRITABLE IN THIS RUN/,
    "without it the run burns turns on writes Claude Code always refuses in CI");
  assert.match(src, /except \.claude\/worktrees\/ and Markdown under \.claude\/agent-memory\//,
    "the documented .claude/ exceptions stay writable and must not be handed back");
  for (const p of [".git,", ".husky,", ".npmrc,", ".mcp.json,", "lefthook.yml;"])
    assert.ok(src.includes(` ${p}`), `the inline protected list must keep ${p.slice(0, -1)}, not only .claude/`);
  assert.match(src, /permission-modes#protected-paths/, "the inline list is partial; the docs link covers the rest");
  assert.match(src, /refused as a sensitive file, do not retry it/,
    "the inline list is partial and the run cannot fetch the docs, so a refusal must not be retried");
  assert.match(src, /a protected-path edit outside THIS PR diff \(every one on an issue run\) — goes in your comment as a fenced diff/,
    "an issue run has no diff to anchor a suggestion, so it needs the fenced-diff route");
});

// Checkout defaults to refs/pull/N/merge on a pull_request event — a merge commit whose sha the
// prompt never names. NOT the cause of #98 (base had not moved, so the merge tree equalled the
// head tree), but a real divergence for any PR that has not merged base in.
test("the review workflow checks out the PR head sha, not the merge ref", () => {
  const src = readWorkflow(".github/workflows/review.yml");
  assert.match(src, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/,
    "without an explicit ref the tree is refs/pull/N/merge, not the reviewed commit");
  assert.match(src, /fetch-depth: 0/,
    "fetch-depth: 0 must stay — a shallow clone has no merge-base and three-dot diffs fail");
});

// `gh api` switches the HTTP method to POST as soon as ANY parameter is added (`-f`/`-F`/`--raw-field`),
// which CLAUDE.md already records for a different reason — it is why `Bash(gh api:*)` is not in `allow`.
// Here it bites as a plain bug: `-F per_page=100` on a GET endpoint POSTs and 404s. It failed run
// 34486242726 on PR #101, where the 404 left the UNREVIEWED-BY-DESIGN branch unable to read the file
// list and the job hard-failed on a PR that was fine. Verified both ways against the live API:
// `…/files?per_page=100` returns the files, `-F per_page=100` returns `{"message": "Not Found"}`.
// Query string only.
test("no gh api call in a workflow adds a parameter, which would flip it to POST", () => {
  // The auto-merge gate too (defined below): its reads are all GETs, and a `-f since=…` there
  // would POST to the comments endpoint and create nothing but a 404 and a gate-error stop.
  // A call that spells `-X POST`, `-X PUT` or `-X PATCH` meant to write (the gate's approval, its dismissal, the
  // follow-up issue's milestone) and is exempt. Lines
  // continued with a trailing `\` are joined first, so a parameter on the next line is seen too.
  const libs = readdirSync(join(REPO_DIR, ACTIONS_DIR, "lib")).filter((n) => n.endsWith(".sh")).map((n) => `${ACTIONS_DIR}lib/${n}`);
  for (const wf of [...REUSABLE.map((f) => REUSABLE_DIR + f), ...ACTIONS.map((a) => `${ACTIONS_DIR}${a}/run.sh`), ...libs]) {
    for (const line of readWorkflow(wf).replace(/\\\n/g, " ").split("\n")) {
      if (!line.includes("gh api") || /gh api\s+-X (?:POST|PUT|PATCH)\s/.test(line)) continue;
      assert.doesNotMatch(
        line,
        / -(?:f|F|-field|-raw-field) /,
        `${wf}: this gh api call adds a parameter, so gh sends POST and the endpoint 404s — put it in the query string:\n    ${line.trim()}`,
      );
    }
  }
});

// The completion gate is an awk program embedded in a `run:` block, so nothing parses it and
// nothing exercised it — `bash -n` above proves it is syntax, not that it counts correctly.
// It got this wrong for real (#102): the terminator was "any non-blank, non-checkbox line", so
// ONE line of prose between two items ended the tracker there, every item below went uncounted,
// and an UNFINISHED review passed the round green. These run the shipped program against the
// exact shapes that broke it.
const awkProgram = (src, name) => {
  const m = new RegExp(`${name}=\\$\\(printf '%s\\\\n' "\\$body" \\| awk '\\n([\\s\\S]*?)'\\)`).exec(src);
  assert.ok(m, `could not extract the ${name} awk program — the verify step's spelling changed`);
  return m[1];
};
const runAwk = (prog, input) => {
  const r = spawnSync("awk", [prog], { input, encoding: "utf8" });
  assert.equal(r.status, 0, `awk failed: ${r.stderr}`);
  return r.stdout.split("\n").filter((l) => l.trim() !== "");
};
const GATE_WF = ".github/workflows/review.yml";
const verifyScript = () => actionScript("review-verify");
const unchecked = (lines) => lines.filter((l) => /^\s*[-*+] \[ \]/.test(l));

test("the completion gate counts checklist items separated by prose (#102)", () => {
  // The regression itself. Before the fix `block` was one line and `pending` was 0, so this
  // review — two of its four tasks unfinished — was reported as complete.
  const body = ["### Review checklist", "- [x] a", "commentary the model put mid-list", "- [ ] b", "- [ ] c"].join("\n");
  const block = runAwk(awkProgram(verifyScript(), "block"), body);
  assert.equal(block.length, 3, `all three items must be in the tracker, got:\n${block.join("\n")}`);
  assert.equal(unchecked(block).length, 2, "both unfinished items must be counted, so the round fails");
});

test("a heading ends the tracker, so follow-ups below it never fail a finished review", () => {
  // The other direction, and the reason the terminator is a heading rather than nothing at all:
  // a `Follow-ups:` list in the findings prose must not report a completed review as UNREVIEWED.
  const body = [
    "### Review checklist", "- [x] a", "- [x] b", "", "### Findings", "Some prose.", "Follow-ups:", "- [ ] later thing",
  ].join("\n");
  const src = verifyScript();
  const block = runAwk(awkProgram(src, "block"), body);
  assert.equal(block.length, 2, `the tracker stops at the heading, got:\n${block.join("\n")}`);
  assert.equal(unchecked(block).length, 0, "a finished review must not be reported UNREVIEWED");
  // Not silently dropped either — #102 was a silent pass, so what falls outside is warned about.
  const trailing = runAwk(awkProgram(src, "trailing"), body);
  assert.deepEqual(trailing.map((l) => l.trim()), ["- [ ] later thing"]);
});

test("nothing trails a review whose checklist is the only checkbox list", () => {
  // Or the warning fires on every ordinary review and stops meaning anything.
  const body = ["### Review checklist", "- [x] a", "- [x] b", "", "### Findings", "No issues."].join("\n");
  assert.deepEqual(runAwk(awkProgram(verifyScript(), "trailing"), body), []);
});

test("a # inside a code fence, or a shebang, does not end the tracker", () => {
  // The heading terminator reintroduced #102 through a side door on its first draft: a review
  // quoting a diff writes `# comment` inside a fence and `#!/bin/sh`, and `^[[:space:]]*#`
  // matched both — items below went uncounted again. Caught by probing the shipped program,
  // not by reading it, which is why these fixtures exist rather than a comment.
  const src = verifyScript();
  const prog = awkProgram(src, "block");
  const fenced = ["### Review checklist", "- [x] a", "```sh", "# rebuild the thing", "```", "- [ ] b", "- [ ] c"];
  assert.equal(runAwk(prog, fenced.join("\n")).length, 3, "a fenced # comment must not terminate the tracker");
  const shebang = ["### Review checklist", "- [x] a", "#!/bin/sh", "- [ ] b"];
  assert.equal(runAwk(prog, shebang.join("\n")).length, 2, "a shebang is not a heading");
  // And the fence cuts the other way too: a checkbox quoted inside one is not a tracker item.
  const quoted = ["### Review checklist", "- [x] a", "```", "- [ ] not a task", "```", "- [x] b"];
  const block = runAwk(prog, quoted.join("\n"));
  assert.equal(block.length, 2, `a checkbox inside a fence is quoted content, got:\n${block.join("\n")}`);
  assert.equal(unchecked(block).length, 0, "a quoted unchecked box must not fail a finished review");
});

// Spec PRs never converged: every finding was carried forward, a reasoned decline counted for
// nothing, and a rule citation shipped at 75 with no likelihood check.
test("the review prompt requires a scenario and settles a reasoned decline", () => {
  const src = collapsed(promptBlock(readWorkflow(".github/workflows/review.yml")));
  assert.match(src, /EVERY RUNTIME-DEFECT FINDING AT 75\+ NAMES ITS SCENARIO/);
  assert.match(src, /A finding that is wrong ON PAPER needs no scenario/,
    "a spec contradiction has no runtime input; capping it at 25 would let a contradictory spec merge");
  assert.match(src, /declined under `## Review focus` → Skip with a reason that REFUTES ITS SCENARIO .* is ANSWERED/);
  assert.match(src, /a reason that REFUTES ITS SCENARIO/, "a decline answers only by refuting the scenario");
  assert.match(src, /the BODY too, with `gh pr view --json body`/,
    "`## Review focus` is often updated after the push that started the run, so the cached body can predate it");
  assert.match(src, /A reason that only EXCUSES the defect .* answers nothing/,
    "an excuse must not settle a finding the bot reported with a scenario");
  assert.match(src, /A SPEC PR is reviewed as one\. When every changed path is under `\.claude\/specs\/`/,
    "the narrowed scope is for specs only: other markdown can be a prompt, which is behaviour");
  assert.doesNotMatch(src, /A comment made there frequently applies here too/,
    "earlier PRs are for settled points, not a source of findings to re-import");
});

test("the review prompt names decisions.md (35 · Req 4.6)", () => {
  assert.match(collapsed(readWorkflow(GATE_WF)),
    /against a resolved decision in `decisions\.md` \(or `00-overview\.md` where there is none\)/);
});

// The merge workflow is not a Claude workflow (no action step, no allowlist), so it stays out of
// WORKFLOWS. This repo does not run it (no auto-merge caller here) — a repo's setup
// installs `callers/claude-auto-merge.yml` where auto-merge is turned on. What it must hold: it runs the DEFAULT branch's copy
// (workflow_run), it listens to the review workflow by its exact name and pins its path, and
// its two parsers — the sensitive-path matcher and the verdict counter — answer correctly.
const MERGE_WORKFLOW = ".github/workflows/auto-merge.yml";
const mergeScript = () => actionScript("auto-merge");
const shellVar = (script, name) => {
  const m = new RegExp(`^${name}='\\n([\\s\\S]*?)'$`, "m").exec(script);
  assert.ok(m, `could not extract ${name} — its spelling in the merge workflow changed`);
  return m[1];
};

// The caller's `on: workflow_run` of the review by name is pinned in callers.test.mjs.
test("the merge workflow pins the review workflow's path and merges only the reviewed commit", () => {
  const src = readWorkflow(MERGE_WORKFLOW);
  assert.match(src, /workflow_run\.path == '\.github\/workflows\/claude-code-review\.yml'/,
    "a name is claimable by any workflow, so the path must be pinned too");
  assert.match(mergeScript(), /--match-head-commit "\$HEAD_SHA"/, "merge only the reviewed commit");
  // Its one checkout is this repo's actions, at the gate's own commit — never PR code.
  const checkouts = stepBlocks(src).filter((s) => /uses: actions\/checkout@/.test(s));
  assert.equal(checkouts.length, 1, "the gate checks out its own actions and nothing else");
  assert.match(checkouts[0], /repository: \$\{\{ job\.workflow_repository \}\}\n\s*ref: \$\{\{ job\.workflow_sha \}\}/,
    "never check out PR code in a job holding a write token");
});

test("the merge workflow's sensitive-path matcher", () => {
  const script = mergeScript();
  const prog = shellVar(script, "SENSITIVE_AWK");
  const builtin = script.match(/^builtin_sensitive='([^']*)'$/m)?.[1];
  assert.ok(builtin, "no `builtin_sensitive=` list in the merge workflow");
  assert.match(script, /^sensitive="\$\{REVIEW_SENSITIVE_PATHS:-@default\}"$/m, "unset means the built-in list");
  const list = "@default";
  const hits = (paths, l = list) => {
    const r = spawnSync("awk", ["-v", `list=${l}`, "-v", `builtin=${builtin}`, prog], { input: paths.join("\n") + "\n", encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split("\n").filter(Boolean);
  };
  assert.deepEqual(hits([".github/workflows/x.yml", ".claude/rules/a.md", "docs/CLAUDE.md", ".husky/pre-commit",
    ".mcp.json", "CLAUDE.local.md"]), [".github/workflows/x.yml", ".claude/rules/a.md", "docs/CLAUDE.md",
    ".husky/pre-commit", ".mcp.json", "CLAUDE.local.md"]);
  assert.deepEqual(hits([".claude/specs/20/tasks.md", "cli/setup.mjs", "README.md", ".claudeignore", "x/.github"]), [],
    "spec files, ordinary code, and look-alike names are not sensitive");
  assert.deepEqual(hits([".devcontainer/devcontainer.json", ".devcontainer/api/Dockerfile", ".devcontainer.json",
    ".devcontainer-notes.md", "docs/devcontainer.json"]),
    [".devcontainer/devcontainer.json", ".devcontainer/api/Dockerfile", ".devcontainer.json"],
    "the files that decide the next container's firewall, mounts and tokens are sensitive");
  assert.deepEqual(hits(["apps/web/.devcontainer/devcontainer.json", "apps/web/.devcontainer/compose.yaml",
    "apps/web/.devcontainer.json", "apps/web/x.devcontainer/a", "apps/web/.devcontainers/a"]),
    ["apps/web/.devcontainer/devcontainer.json", "apps/web/.devcontainer/compose.yaml", "apps/web/.devcontainer.json"],
    "a sub-folder's devcontainer config is one too, for a person who opens that folder");
  assert.deepEqual(hits(["a/b/c.txt", "b/c.txt", "x/ab/c.txt", "b.txt"], "**/b/"), ["a/b/c.txt", "b/c.txt"],
    "**/dir/ is a directory of that name at any depth, the root included");
  assert.deepEqual(hits(["docker/dev.Dockerfile", ".github/x.yml", ".claude/specs/x.md", "src/a.js"], "@default docker/"),
    ["docker/dev.Dockerfile", ".github/x.yml"], "@default adds the built-in list, its exceptions included");
  assert.deepEqual(hits([".github/x.yml", ".husky/pre-commit"], "@default !.husky/"), [".github/x.yml"],
    "an exception narrows the built-in list");
  assert.deepEqual(hits([".github/x.yml", "infra/a.tf"], "infra/"), ["infra/a.tf"], "a list without @default replaces it");
  assert.deepEqual(hits(["a/b.txt", "a/c.txt", "b.txt"], "a/ !a/c.txt"), ["a/b.txt"], "an exception wins over a match");
  assert.deepEqual(hits(["src/x.js", "x.js"], "src/x.js"), ["src/x.js"], "an entry with a slash is an exact path");
});

test("the follow-ups workflow lists every open finding to file, outside code fences", () => {
  const prog = shellVar(actionScript("followups"), "FOLLOWUPS_AWK");
  const list = (body) => {
    const r = spawnSync("awk", [prog], { input: body, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const body = [
    "Round 2 of 5 · VERDICT: CLEAN",
    "- [blocking] (75) merged past",
    "- [non-blocking] (50) first",
    "  its scenario",
    "  ```suggestion",
    "  x",
    "  ```",
    "- [non-blocking] (60) second\r",
    "prose after the list",
    "  indented prose, not a continuation",
    "```",
    "- [non-blocking] (55) quoted in a fence — not filed",
    "```",
    "VERDICT: CLEAN",
  ].join("\n") + "\n";
  assert.equal(list(body),
    "- [ ] [blocking] (75) merged past\n- [ ] [non-blocking] (50) first\n  its scenario\n  ```suggestion\n  x\n  ```\n- [ ] [non-blocking] (60) second\n");
  assert.equal(list("Round 1 of 5 · VERDICT: CLEAN\n\nVERDICT: CLEAN\n"), "", "no findings, nothing to file");
  // #495 round 1: a blank line inside a bullet's own fence must not end the bullet, or its
  // closing fence opens a top-level one and every later finding is lost.
  assert.equal(list("- [non-blocking] (50) a\n  ```\n  x\n\n  y\n  ```\n- [non-blocking] (60) b\n"),
    "- [ ] [non-blocking] (50) a\n  ```\n  x\n\n  y\n  ```\n- [ ] [non-blocking] (60) b\n");
  // A blank line that ends a bullet is not carried into the list.
  assert.equal(list("- [non-blocking] (50) a\n\n- [non-blocking] (60) b\n\nprose\n"),
    "- [ ] [non-blocking] (50) a\n- [ ] [non-blocking] (60) b\n");
  // #495 review: column-0 code inside a bullet's own fence stays in the bullet, re-indented to
  // the fence, and the closing fence does not open a top-level one.
  assert.equal(list("- [non-blocking] (50) a\n  ```suggestion\nx = 1\n  ```\n- [non-blocking] (60) b\n"),
    "- [ ] [non-blocking] (50) a\n  ```suggestion\n  x = 1\n  ```\n- [ ] [non-blocking] (60) b\n");
  // Any list marker, a bolded tag, and items nested under a group, dedented to the top level;
  // a sibling at the item's own indent ends it.
  assert.equal(list("* **[non-blocking]** (50) a\n  scen\n1. [non-blocking] (55) c\n2) [non-blocking] (56) d\n+ [non-blocking] (57) e\n"),
    "- [ ] **[non-blocking]** (50) a\n  scen\n- [ ] [non-blocking] (55) c\n- [ ] [non-blocking] (56) d\n- [ ] [non-blocking] (57) e\n");
  assert.equal(list("- Findings\n  - [non-blocking] (50) n1\n    detail\n  - [blocking] (75) x\n    its scenario\n  - [non-blocking] (51) n2\n"),
    "- [ ] [non-blocking] (50) n1\n  detail\n- [ ] [blocking] (75) x\n  its scenario\n- [ ] [non-blocking] (51) n2\n");
  // Only the two tags: an untagged item or a look-alike tag is not a finding.
  assert.equal(list("- [blocker] (75) x\n- plain item\n- **[blocking]** (80) y\n"), "- [ ] **[blocking]** (80) y\n");
});

test("the merge workflow reads exactly one verdict, outside code fences", () => {
  const prog = shellVar(mergeScript(), "VERDICT_AWK");
  const verdicts = (lines) => runAwk(prog, lines.join("\n"));
  assert.deepEqual(verdicts(["### Review checklist", "- [x] a", "", "VERDICT: CLEAN"]), ["VERDICT: CLEAN"]);
  assert.deepEqual(verdicts(["VERDICT: BLOCKING 2\r", "VERDICT: CLEAN  "]), ["VERDICT: BLOCKING 2", "VERDICT: CLEAN"],
    "two verdicts are both reported, so the step refuses to pick one");
  assert.deepEqual(verdicts(["```", "VERDICT: CLEAN", "```", "VERDICT: BLOCKING 1"]), ["VERDICT: BLOCKING 1"],
    "a quoted verdict inside a fence is not the verdict");
  assert.deepEqual(verdicts(["VERDICT: BLOCKING 0", "verdict: clean", "> VERDICT: CLEAN", "VERDICT: CLEAN now"]), [],
    "malformed lines are no verdict");
});

// Spec 20 § 1: the review ends in a verdict the auto-merge gate reads, and opens with a status
// line `watch-pr` reads. The live copy carries both too since #383 (byte-identical, above).
// The verdict grammar is the GATE's, extracted from its `VERDICT_AWK`, never retyped here: a
// prompt that teaches one spelling while the gate parses another merges nothing, silently.
const REVIEW_TEMPLATE = ".github/workflows/review.yml";
const gateVerdictRe = () => {
  const m = shellVar(mergeScript(), "VERDICT_AWK").match(/!fence && \/(\^VERDICT: [^/]*\$)\/ \{ print \}/);
  assert.ok(m, "could not extract the verdict regex from VERDICT_AWK — its spelling changed");
  return new RegExp(m[1]);
};
// What `watch-pr` and the panel match the status line with (design § 3 *Status line*).
const STATUS_READER_RE = /^Round [0-9]+ of [0-9]+ · VERDICT: /;
const promptLines = (src) => promptBlock(src).split("\n").map((l) => l.trim());

test("the review prompt tags every finding and reports from 50, blocking from 75 (Req 1.1, 1.3)", () => {
  const src = collapsed(promptBlock(readWorkflow(REVIEW_TEMPLATE)));
  assert.match(src, /`\[blocking\]` when it scored 75 or above/, "the blocking tag and its threshold");
  assert.match(src, /`\[non-blocking\]` when it scored 50–74/, "the non-blocking tag and its band");
  assert.match(src, /ONE bullet that carries its score and a tag/, "one bullet per finding, score and tag on it");
  // followups.yml files every tagged bullet of the last comment, so a resolved one must lose its tag.
  assert.match(src, /A fixed or answered one goes on a PLAIN bullet with no `\[blocking\]` or `\[non-blocking\]` tag and no score/,
    "a resolved finding is untagged, or the merge files it as open");
  assert.match(src, /report every finding scored 50 or above/, "the reporting floor is 50, so the issue after a merge carries the rest");
  assert.doesNotMatch(src, /report only those at 75 or above/, "the old 75 reporting floor is gone");
  // The anchors are what the tags are cut from; lowering the floor must not have dropped them.
  for (const anchor of ["0 =", "25 =", "50 =", "75 =", "100 ="]) assert.ok(src.includes(anchor), `the ${anchor} anchor`);
});

test("the review prompt opens with one status line below the action's header (Req 1.5)", () => {
  const raw = readWorkflow(REVIEW_TEMPLATE);
  const src = collapsed(promptBlock(raw));
  assert.match(src, /FIRST line of your own text/);
  assert.match(src, /below the "Claude finished/, "the action writes its header above the reviewer's text");
  assert.match(src, /exactly once, outside any code fence/);
  const verdict = gateVerdictRe();
  const status = promptLines(raw).filter((l) => l.startsWith("Round "));
  assert.ok(status.length >= 2, `expected the CLEAN and BLOCKING status examples, found:\n${status.join("\n")}`);
  for (const line of status) {
    const m = line.match(/^Round \$\{\{ steps\.round\.outputs\.n \}\} of \$\{\{ steps\.round\.outputs\.budget \}\} · (VERDICT: .*)$/);
    assert.ok(m, `the status line must take n and budget from the round step: ${line}`);
    assert.match(m[1], verdict, `the status line's verdict must be in the gate's grammar: ${line}`);
    // Rendered as the action will render it, the reader matches it and the GATE does not — the
    // gate counts verdict lines and refuses anything but exactly one.
    const rendered = line.replace("${{ steps.round.outputs.n }}", "2").replace("${{ steps.round.outputs.budget }}", "3");
    assert.match(rendered, STATUS_READER_RE);
    assert.doesNotMatch(rendered, verdict, "the status line must not itself count as the gate's verdict line");
  }
});

// The comment is public mid-run: a verdict written before the checklist is done reads as a
// finished review to a person, so the in-progress status line carries no verdict for any reader.
test("the review prompt writes no verdict until its final update", () => {
  const src = collapsed(promptBlock(readWorkflow(REVIEW_TEMPLATE)));
  assert.match(src, /WRITE NO VERDICT UNTIL THE REVIEW IS DONE/);
  const m = src.match(/reads `(Round \$\{\{ steps\.round\.outputs\.n \}\} of \$\{\{ steps\.round\.outputs\.budget \}\} · [^`]+)`/);
  assert.ok(m, "the prompt must spell out the in-progress status line");
  const rendered = m[1].replace("${{ steps.round.outputs.n }}", "1").replace("${{ steps.round.outputs.budget }}", "3");
  assert.doesNotMatch(rendered, STATUS_READER_RE, "the in-progress line must not read as a status line");
  assert.doesNotMatch(rendered, gateVerdictRe(), "nor as the gate's verdict line");
  assert.match(src, /holds no `VERDICT:` line at all/);
  assert.match(src, /Only the final update, with every checklist box ticked/);
});

// A review that ticked its checklist but never made the final update leaves no verdict; the
// verify step fails that round itself, with the gate's own program so the two cannot disagree.
test("the verify step fails a finished checklist with no verdict line, by the gate's program", () => {
  const prog = awkProgram(verifyScript(), "verdicts");
  const norm = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
  assert.equal(norm(prog), norm(shellVar(mergeScript(), "VERDICT_AWK")), "the verify step's verdict program must be the gate's VERDICT_AWK");
  const placeholder = ["Round 1 of 3 · Reviewing…", "", "### Review checklist", "- [x] a", "- [x] b"].join("\n");
  assert.deepEqual(runAwk(prog, placeholder), [], "an in-progress comment holds no verdict");
  assert.match(verifyScript(), /if \[ "\$nverdicts" -eq 0 \]; then\n\s*echo "::error::[^"]*UNREVIEWED[^"]*"\n\s*exit 1/);
  assert.match(verifyScript(), /if \[ "\$nverdicts" -ne 1 \]; then\n\s*echo "::error::[^"]*UNREVIEWED[^"]*"\n\s*exit 1/);
});

// The run's conclusion is the verdict: a verified BLOCKING round fails the run, last, so it dumps
// no transcript, and nothing but the verify step's checked line decides it.
test("the review run fails on a verified BLOCKING verdict, as its last step", () => {
  const steps = stepBlocks(readWorkflow(REVIEW_WF));
  const last = steps.at(-1);
  assert.match(last, /- name: Fail the round on a blocking verdict\n/, "the verdict step is the last step");
  // `contains`: the verified verdict is `VERDICT: CLEAN` or `VERDICT: BLOCKING <k>`, and a `: ` in
  // the expression would not parse as YAML.
  assert.match(last, /\n\s*if: \$\{\{ contains\(steps\.verify\.outputs\.verdict, 'BLOCKING'\) \}\}\n/);
  assert.match(last, /\n\s*VERDICT: \$\{\{ steps\.verify\.outputs\.verdict \}\}\n[\s\S]*exit 1\n/);
  assert.doesNotMatch(last.split("run: |")[1], /\$\{\{/, "the run block reads the verdict from env only");
  assert.ok(steps.some((s) => /- name: Verify the review actually completed\n\s*id: verify\n/.test(s)), "the verify step carries id: verify");
  assert.match(actionYml("review-verify"), /\n {2}verdict:\n[\s\S]*value: \$\{\{ steps\.run\.outputs\.verdict \}\}\n[\s\S]*- id: run\n/);
  // Set only past every check: the success echo is the line before it.
  assert.match(verifyScript(), /echo "Review completed:[^\n]*\n(?:#[^\n]*\n)*echo "verdict=\$verdicts" >> "\$\{GITHUB_OUTPUT:-\/dev\/null\}"\n?$/);
});

// The verdict and status checks run as shipped, from the verdict count to the success echo, so a
// comment that keeps `Reviewing…`, repeats or malforms the status line, or disagrees with the
// comment's verdict line fails the round (#490) — and a good one passes.
test("the verify step requires one status line matching the round and the verdict (#490)", () => {
  const wf = readWorkflow(GATE_WF);
  const src = verifyScript();
  // The run below injects the numbers, so the step must really carry the round step's, through to
  // the script's env.
  assert.match(wf, /\n\s*round-n: \$\{\{ steps\.round\.outputs\.n \}\}\n\s*round-budget: \$\{\{ steps\.round\.outputs\.budget \}\}\n/);
  assert.match(actionYml("review-verify"), /\n\s*ROUND_N: \$\{\{ inputs\.round-n \}\}\n\s*ROUND_BUDGET: \$\{\{ inputs\.round-budget \}\}\n/);
  assert.match(wf, /\n\s*id: round\n/);
  assert.match(actionScript("review-round"), /echo "n=\$n" >> "\$GITHUB_OUTPUT"\n\s*echo "budget=\$budget" >> "\$GITHUB_OUTPUT"/);
  assert.match(actionYml("review-round"), /value: \$\{\{ steps\.run\.outputs\.n \}\}[\s\S]*value: \$\{\{ steps\.run\.outputs\.budget \}\}/,
    "the action passes the script's outputs on");
  const m = /\n(\s*verdicts=\$\(printf[\s\S]*?\n\s*echo "Review completed:[^\n]*)\n/.exec(src);
  assert.ok(m, "could not extract the verify step's verdict and status checks — their spelling changed");
  const run = (lines) => spawnSync("bash", ["-c", m[1]], {
    env: { ...process.env, body: lines.join("\n"), RUN_ID: "1", ROUND_N: "2", ROUND_BUDGET: "3" }, encoding: "utf8",
  });
  const tail = ["### Review checklist", "- [x] a", "", "VERDICT: BLOCKING 1"];
  const good = run(["Round 2 of 3 · VERDICT: BLOCKING 1", ...tail]);
  assert.equal(good.status, 0, good.stdout);
  const fenced = run(["Round 2 of 3 · VERDICT: BLOCKING 1", "```", "Round 2 of 3 · Reviewing…", "```", ...tail]);
  assert.equal(fenced.status, 0, `a fenced status line is not counted: ${fenced.stdout}`);
  // Each shape to the message its own branch prints, so a dropped branch cannot hide behind another.
  const bad = [
    ["no verdict line", ["Round 2 of 3 · Reviewing…", "### Review checklist", "- [x] a"], /holds no verdict line/],
    ["two verdict lines", ["Round 2 of 3 · VERDICT: BLOCKING 1", "VERDICT: CLEAN", ...tail], /holds 2 verdict lines/],
    ["no status line", tail, /holds no status line/],
    ["Reviewing… kept beside the swap", ["Round 2 of 3 · Reviewing…", "Round 2 of 3 · VERDICT: BLOCKING 1", ...tail], /holds 2 status lines/],
    ["status line repeated", ["Round 2 of 3 · VERDICT: BLOCKING 1", "Round 2 of 3 · VERDICT: BLOCKING 1", ...tail], /holds 2 status lines/],
    ["malformed status verdict", ["Round 2 of 3 · VERDICT: pending", ...tail], /status line does not read/, true],
    ["status disagrees with the comment's verdict line", ["Round 2 of 3 · VERDICT: CLEAN", ...tail], /status line does not read/, true],
    ["reviewer's own round numbers", ["Round 7 of 9 · VERDICT: BLOCKING 1", ...tail], /status line does not read/, true],
    ["a carriage return inside the status line", ["Round 2 of 3 · x\r::warning::injected", ...tail], /status line does not read/, true],
  ];
  for (const [name, lines, message, printsLine] of bad) {
    const r = run(lines);
    assert.equal(r.status, 1, `${name} must fail the round`);
    assert.match(r.stdout, /^::error::[^\n]*UNREVIEWED/m, `${name} must say UNREVIEWED`);
    assert.match(r.stdout, message, `${name} must print its own branch's message`);
    // A mismatch prints the line it found, so a malformed verdict, a disagreement and made-up
    // numbers (one message) are told apart — inside a stop-commands fence, because a lone \r in
    // the reviewer's line ends a line for the runner, which would read what follows as a command.
    if (printsLine) {
      const fence = /::stop-commands::(stopcmd-[0-9a-f]{32})\n([^\n]*)\n::\1::\n/.exec(r.stdout);
      assert.ok(fence, `${name} must print the status line it found inside a stop-commands fence`);
      assert.equal(fence[2], lines[0], `${name} must print the status line it found`);
    }
  }
  // The prompt keeps every other `Round <n> of <b> · ` line inside a fence, since the pass counts them.
  assert.match(collapsed(promptBlock(wf)), /status line is the only line outside a code fence that starts `Round <n> of <b> · ` \(only a ``` fence counts; a ~~~ fence is not read as one\)/);
});

test("the review prompt ends on one verdict line in the gate's exact grammar (Req 1.2)", () => {
  const raw = readWorkflow(REVIEW_TEMPLATE);
  const verdict = gateVerdictRe();
  const finals = promptLines(raw).filter((l) => verdict.test(l));
  assert.ok(finals.includes("VERDICT: CLEAN"), "the prompt must show `VERDICT: CLEAN` on a line of its own");
  assert.ok(finals.some((l) => /^VERDICT: BLOCKING [1-9]/.test(l)), "and a `VERDICT: BLOCKING <k>` example");
  const src = collapsed(promptBlock(raw));
  assert.match(src, /LAST line of the comment/);
  assert.match(src, /STILL OPEN ones included/, "k counts earlier rounds' open blockers too");
  // End to end: a comment built from the prompt's own example lines, as the action posts it,
  // yields exactly one verdict to the gate's real awk program.
  const status = promptLines(raw).find((l) => l.startsWith("Round ") && l.endsWith("CLEAN"))
    .replace("${{ steps.round.outputs.n }}", "1").replace("${{ steps.round.outputs.budget }}", "3");
  const comment = ["**Claude finished @x's task in 2m** —— [View job](https://github.com/o/r/actions/runs/1)", "", status,
    "", "### Review checklist", "- [x] review", "", "### Findings", "- [non-blocking] (score 50) a nit", "", "VERDICT: CLEAN"];
  assert.deepEqual(runAwk(shellVar(mergeScript(), "VERDICT_AWK"), comment.join("\n")), ["VERDICT: CLEAN"]);
});

test("the round step runs before the review and counts this PR's finished reviews (Req 1.5)", () => {
  const src = readWorkflow(REVIEW_TEMPLATE);
  const step = stepWithId(src, "round");
  assert.ok(step, "no step with id: round");
  assert.ok(src.indexOf(step) < src.indexOf(stepWithId(src, "review")), "the round step must run before the review");
  assert.match(step, /uses: \.\/\.fixdings-actions\/actions\/review-round\n/);
  const script = actionScript("review-round");
  assert.doesNotMatch(script, /\$\{\{/, "values reach the shell through env, never interpolated into run:");
  assert.match(script, /^\. "\$GITHUB_ACTION_PATH\/\.\.\/lib\/run-comment\.sh"$/m, "reads the comments through the shared lib");
  assert.match(script, /\bfinished_rounds "\$REPO" "\$PR"/);
  assert.match(readFileSync(join(actionPath("lib"), "run-comment.sh"), "utf8"), /finished_rounds\(\) \{\n[^}]*gh api --paginate /,
    "unpaged, the comments endpoint returns the oldest 100 only");
  assert.match(step, /budget: \$\{\{ inputs\.round-budget \}\}/);
  assert.match(actionYml("review-round"), /BUDGET: \$\{\{ inputs\.budget \}\}/);
  assert.match(actionYml("review-round"), /PR: \$\{\{ github\.event\.pull_request\.number \}\}/);

  // Run it against a fake `gh` that prints the comment pages as `gh api --paginate` does:
  // one JSON array per page, back to back.
  const dir = mkdtempSync(join(tmpdir(), "round-"));
  try {
    const job = (id) => `**Claude finished @x's task** —— [View job](https://github.com/o/r/actions/runs/${id})`;
    const c = (login, ...lines) => ({ user: { login }, body: lines.join("\n") });
    const page1 = [
      c("fixdings[bot]", job(1), "", "Round 1 of 3 · VERDICT: BLOCKING 2", "", "VERDICT: BLOCKING 2"), // finished: a round
      c("fixdings[bot]", job(2), "", "Round 2 of 3 · Reviewing…"), // crashed or cancelled before its verdict: not a round
      c("someone", job(3), "", "Round 9 of 3 · VERDICT: CLEAN"), // a person quoting one: not the bot
      c("fixdings[bot]", job(4), "", "```", "Round 2 of 3 · VERDICT: CLEAN", "```"), // fenced: not a status line
    ];
    const page2 = [
      c("fixdings[bot]", job(5), "", "Round 2 of 3 · VERDICT: CLEAN  \r", "", "VERDICT: CLEAN"), // finished, CRLF + trailing space: a round
      c("fixdings[bot]", job(6), "", "Round 3 of 3 · VERDICT: CLEAN", "Round 3 of 3 · VERDICT: CLEAN"), // two status lines, refused by verify: not a round
      c("fixdings[bot]", "Round 3 of 3 · VERDICT: CLEAN"), // no job link: not a tracking comment
      c("fixdings[bot]", job(7), "", "Tag reply, no status line"), // claude.yml's comment: not a round
      // Each fails verify UNREVIEWED, so its re-run is that round: not a round here either.
      c("fixdings[bot]", job(8), "", "Round 3 of 3 · Reviewing…", "Round 3 of 3 · VERDICT: CLEAN", "", "VERDICT: CLEAN"), // kept Reviewing… line
      c("fixdings[bot]", job(9), "", "Round 3 of 3 · VERDICT: CLEAN"), // no verdict line
      c("fixdings[bot]", job(10), "", "Round 3 of 3 · VERDICT: CLEAN", "", "VERDICT: BLOCKING 1"), // status and verdict disagree
      c("fixdings[bot]", job(11), "", "Round 3 of 3 · VERDICT: CLEAN", "", "VERDICT: CLEAN", "VERDICT: CLEAN"), // two verdict lines
    ];
    writeFileSync(join(dir, "pages"), JSON.stringify(page1) + JSON.stringify(page2));
    writeFileSync(join(dir, "gh"), [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$FAKE_DIR/args"',
      '[ -n "$FAKE_FAIL" ] && exit 1',
      'cat "$FAKE_DIR/pages"',
    ].join("\n"));
    chmodSync(join(dir, "gh"), 0o755);
    const run = (budget, extra = {}) => {
      const out = join(dir, "out");
      writeFileSync(out, "");
      const r = spawnSync("bash", ["-e"], {
        input: script,
        encoding: "utf8",
        env: {
          ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GITHUB_OUTPUT: out,
          GITHUB_ACTION_PATH: actionPath("review-round"), GH_TOKEN: "x", REPO: "o/r", PR: "7", BUDGET: budget, ...extra,
        },
      });
      return { r, outputs: Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("="))) };
    };
    const ok = (budget, extra) => {
      const { r, outputs } = run(budget, extra);
      assert.equal(r.status, 0, `the round step failed:\n${r.stdout}${r.stderr}`);
      return outputs;
    };
    assert.deepEqual(ok("5"), { n: "3", budget: "5" }, "2 finished reviews, so round 3; budget from the variable");
    assert.deepEqual(ok(""), { n: "3", budget: "3" }, "no variable (no auto-merge): budget 3");
    assert.deepEqual(ok("0"), { n: "3", budget: "3" }, "not a whole number ≥ 1: budget 3, as watch-pr reads it");
    // A re-run is counted by what earlier attempts finished, never by its attempt number.
    assert.deepEqual(ok("3", { GITHUB_RUN_ATTEMPT: "4" }), { n: "3", budget: "3" }, "a re-run of a crashed round is that round, not a new one");
    const args = readFileSync(join(dir, "args"), "utf8").split("\n");
    assert.ok(args.includes("--paginate") && args.includes("repos/o/r/issues/7/comments?per_page=100"), `gh api args: ${args}`);

    writeFileSync(join(dir, "pages"), "[]");
    assert.deepEqual(ok(""), { n: "1", budget: "3" }, "no finished review yet: round 1");

    const { r, outputs } = run("", { FAKE_FAIL: "1" });
    assert.notEqual(r.status, 0, "a failed read must fail the step, not guess a round");
    assert.deepEqual(outputs, {}, "no round is output on a failed read");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a PR made wholly by the release app is cleared without a review; any other is reviewed", () => {
  const src = readWorkflow(REVIEW_TEMPLATE);
  const step = stepWithId(src, "release");
  assert.ok(src.indexOf(stepWithId(src, "round")) < src.indexOf(step) && src.indexOf(step) < src.indexOf(stepWithId(src, "review")),
    "it needs the round's numbers and decides whether the review runs");
  assert.match(stepWithId(src, "review"), /^ {8}if: \$\{\{ steps\.release\.outputs\.clean != 'true' \}\}$/m);

  const BOT = "fixdings-releaser[bot]";
  const HEAD = "b".repeat(40);
  const commit = (o = {}) => ({ sha: HEAD, author: { login: BOT }, committer: { login: "web-flow" }, commit: { verification: { verified: true } }, ...o });
  const older = (o = {}) => commit({ sha: "a".repeat(40), ...o });
  const dir = mkdtempSync(join(tmpdir(), "release-pr-"));
  try {
    // Each page is its own JSON array, back to back, as `gh api --paginate` prints them. The verify
    // step's reads are answered too, so the comment posted here is run through the real check.
    writeFileSync(join(dir, "gh"), [
      "#!/bin/sh",
      'case "$*" in',
      '  *"/pulls/7/commits?per_page=100"*) [ -z "$FAKE_FAIL" ] && cat "$FAKE_DIR/commits" ;;',
      '  "pr comment 7 -R o/r --body-file "*) [ -z "$FAKE_NO_COMMENT" ] && cp "$7" "$FAKE_DIR/comment" ;;',
      '  *"/actions/runs/99 "*) echo 2026-10-06T10:00:00Z ;;',
      '  *"/issues/7/comments?per_page=100"*) jq -Rs \'[{id: 1, user: {login: "fixdings[bot]"}, created_at: "2026-10-06T10:00:05Z", body: .}]\' "$FAKE_DIR/comment" ;;',
      "  *) exit 1 ;;",
      "esac",
    ].join("\n"));
    chmodSync(join(dir, "gh"), 0o755);
    const sh = (action, env) => spawnSync("bash", [join(actionPath(action), "run.sh")], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GITHUB_ACTION_PATH: actionPath(action), GITHUB_OUTPUT: join(dir, "out"),
        GITHUB_SERVER_URL: "https://github.com", GH_TOKEN: "x", REPO: "o/r", PR: "7", RUN_ID: "99", ROUND_N: "1", ROUND_BUDGET: "5", ...env },
    });
    const run = (pages, env = {}) => {
      rmSync(join(dir, "comment"), { force: true });
      writeFileSync(join(dir, "out"), "");
      writeFileSync(join(dir, "commits"), pages.map((p) => JSON.stringify(p)).join(""));
      const r = sh("review-release", { PR_AUTHOR: BOT, HEAD_SHA: HEAD, ...env });
      return { r, out: readFileSync(join(dir, "out"), "utf8"), commented: existsSync(join(dir, "comment")) };
    };

    for (const pages of [[[commit()]], [[older()], [commit()]]]) {
      const { r, out } = run(pages);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(out, "clean=true\n");
      const v = sh("review-verify", { REVIEW_OUTCOME: "skipped", EXECUTION_FILE: "", GITHUB_WORKFLOW_REF: "o/r/.github/workflows/claude-code-review.yml@x" });
      assert.equal(v.status, 0, `the verify step must accept the comment:\n${v.stdout}${v.stderr}`);
      assert.match(readFileSync(join(dir, "out"), "utf8"), /^verdict=VERDICT: CLEAN$/m);
      assert.deepEqual(runAwk(shellVar(mergeScript(), "VERDICT_AWK"), readFileSync(join(dir, "comment"), "utf8")), ["VERDICT: CLEAN"], "the gate reads it as clean");
    }

    for (const [why, pages, env] of [
      ["another author's PR", [[commit()]], { PR_AUTHOR: "someone" }],
      ["a person's commit on the branch", [[older({ author: { login: "someone" } }), commit()]]],
      ["a person's commit on an earlier page", [[older({ author: { login: "someone" } })], [commit()]]],
      ["a pushed commit naming the app as author", [[commit({ committer: { login: "someone" } })]]],
      ["an unverified commit", [[commit({ commit: { verification: { verified: false } } })]]],
      ["a commit with no GitHub account", [[commit({ author: null })]]],
      ["a list that does not end at the head", [[older()]]],
      ["no commits", [[]]],
      ["a failed read", [[commit()]], { FAKE_FAIL: "1" }],
    ]) {
      const { r, out, commented } = run(pages, env);
      assert.equal(r.status, 0, `${why}: ${r.stdout}${r.stderr}`);
      assert.equal(out, "", `${why}: the review must run`);
      assert.ok(!commented, `${why}: no verdict is posted`);
    }

    const { r, out } = run([[commit()]], { FAKE_NO_COMMENT: "1" });
    assert.notEqual(r.status, 0, "a verdict that could not be posted fails the step");
    assert.equal(out, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Spec 20 § 2's extra stops (Req 2.1, 2.8–2.12). The gate's stop-or-merge choice is a pure shell
// function, `decide`, over facts the reads gathered — so the ORDER of the stops, which is the
// part that goes wrong silently (a stale run labelled, an edited workflow reported as a failed
// review), is run here over fixtures rather than read off the YAML. `comment_body` is the comment
// every stop posts; `REVIEWS_JQ` is the change-request reader.
const STOP_TOKENS = ["needs-human", "review-failed", "merge-refused", "conflict", "gate-error", "changes-requested"];
const shellFn = (script, name) => {
  const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m").exec(script);
  assert.ok(m, `could not extract the ${name} function — its spelling in the merge workflow changed`);
  return m[0];
};
const runFn = (fnSrc, call, env) => {
  const r = spawnSync("bash", ["-e"], { input: `${fnSrc}\n${call}\n`, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
// `decide` with the 2.9 exception it calls, and the bot logins that exception reads.
const shellConst = (name, src = mergeScript()) => new RegExp(`^${name}='([^']*)'$`, "m").exec(src)?.[1];
const decideFn = () => ["trusted_author", "trusted_bot", "decide"].map((f) => shellFn(mergeScript(), f)).join("\n");
// A PR the gate merges: every fact as the reads report it for a clean, unmoved, insider PR.
const CLEAN_FACTS = {
  CLAUDE_BOT: shellConst("CLAUDE_BOT", readWorkflow(`${ACTIONS_DIR}lib/run-comment.sh`)),
  TOKEN_BOT: shellConst("TOKEN_BOT"), DEPENDABOT_BOT: shellConst("DEPENDABOT_BOT"), RELEASER_BOT: shellConst("RELEASER_BOT", readWorkflow(`${ACTIONS_DIR}lib/trust.sh`)),
  APPROVAL_BOT: shellConst("APPROVAL_BOT", readWorkflow(`${ACTIONS_DIR}lib/trust.sh`)), GATE_BOT: "fixdings[bot]",
  failed: "", pr_state: "open", pr_draft: "false", pr_head: "abc", pr_base: "main", author: "MEMBER",
  wf_changed: "", nfiles: "1", pr_files: "1", hits: "", changes: "0", verdicts: "VERDICT: CLEAN",
  HEAD_SHA: "abc", DEFAULT_BRANCH: "main", RUN_CONCLUSION: "success", is_land: "", members: "",
};

test("the gate admits a failed review run, still pinned to the review workflow (Req 2.1, 2.10)", () => {
  const src = readWorkflow(MERGE_WORKFLOW);
  const cond = collapsed(src.match(/^ {4}if: >-\n((?: {6}.*\n)+)/m)[1]);
  assert.match(cond, /github\.event\.workflow_run\.conclusion == 'success' \|\| github\.event\.workflow_run\.conclusion == 'failure'/,
    "a failed review must reach the gate, or it stops nobody");
  for (const pin of ["workflow_run.event == 'pull_request'", "workflow_run.path == '.github/workflows/claude-code-review.yml'",
    "workflow_run.pull_requests[0] != null"]) {
    assert.ok(cond.includes(pin), `the job if lost its pin: ${pin}`);
  }
  assert.doesNotMatch(src, /^\s+(?:permission-)?actions: write/m, "the gate never re-runs a review — the user does (Req 2.10)");
  assert.equal(mintPermissions(src).actions, "read", "`gh pr checks` reads each check's workflow run — without `actions: read` it fails (#366)");
  assert.match(src, /^ {10}private-key: \$\{\{ secrets\.FIXDINGS_APPROVAL_APP_PRIVATE_KEY \}\}$/m,
    "the gate acts as fixdings-approval, never as fixdings[bot], the author of Claude's PRs");
  assert.doesNotMatch(src, /continue-on-error/, "the app is required: a failed mint stops the gate, it never falls back");
  assert.match(actionYml("auto-merge"), /RUN_CONCLUSION: \$\{\{ github\.event\.workflow_run\.conclusion \}\}/);
});

// Accepted, and written down where the merge happens: a merge made with GITHUB_TOKEN creates no
// new workflow run, so the default branch's `push` workflows do not start for it.
test("the gate records that its GITHUB_TOKEN merge starts no push workflow", () => {
  const script = mergeScript();
  const merge = script.indexOf("gh pr merge");
  const before = script.slice(Math.max(0, merge - 800), merge);
  assert.match(collapsed(before), /GITHUB_TOKEN.*no `push` workflow/);
});

test("the gate's decision over fixtures: order, staleness first, no label for a stale run (Req 2.2, 2.9–2.12)", () => {
  const decide = decideFn();
  const run = (over) => {
    const r = runFn(decide, "decide", { ...CLEAN_FACTS, ...over });
    assert.equal(r.status, 0, `decide failed:\n${r.err}`);
    return r.out.trim();
  };
  const token = (over) => run(over).split(" ")[0];
  assert.equal(run({}), "merge", "a clean, unmoved, insider PR merges");
  // 2.9: the outside author.
  for (const author of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE", "MANNEQUIN", ""]) {
    assert.equal(run({ author }), "needs-human outsider", `author_association ${author || "(empty)"} is an outsider`);
  }
  for (const author of ["OWNER", "MEMBER", "COLLABORATOR"]) assert.equal(run({ author }), "merge", `${author} is trusted`);
  // A private org member reads as CONTRIBUTOR to the gate's token: write access trusts them.
  for (const author_perm of ["admin", "write"]) {
    assert.equal(run({ author: "CONTRIBUTOR", author_perm }), "merge", `${author_perm} access is trusted`);
  }
  for (const author_perm of ["read", "none", ""]) {
    assert.equal(run({ author: "CONTRIBUTOR", author_perm }), "needs-human outsider", `${author_perm || "(unread)"} access is not`);
  }
  // A bot's PR (author_association NONE): in a private repo the repo's own bots are trusted. In a
  // public repo anyone can write the issue or comment a bot acts on, so only the fixdings apps:
  // Claude's PR when the issue it came from has a trusted author (`source_trusted`).
  const claudePr = { author: "NONE", pr_author_login: "fixdings[bot]", pr_head_ref: "claude/issue-7-1", REPO_PRIVATE: "true" };
  assert.equal(run(claudePr), "merge", "Claude's PR in a private repo merges");
  assert.equal(run({ ...claudePr, REPO_PRIVATE: "false" }), "needs-human outsider", "a public repo stops an unchecked issue");
  assert.equal(run({ ...claudePr, REPO_PRIVATE: "false", source_trusted: "yes" }), "merge", "a public repo merges a trusted issue's PR");
  assert.equal(run({ ...claudePr, REPO_PRIVATE: "", source_trusted: "yes" }), "needs-human outsider", "an unknown visibility keeps the stop");
  assert.equal(run({ ...claudePr, pr_author_login: "someone", REPO_PRIVATE: "false", source_trusted: "yes" }), "needs-human outsider",
    "a trusted issue trusts only Claude's PR");
  assert.equal(run({ ...claudePr, pr_author_login: "someone" }), "needs-human outsider", "only a listed bot");
  for (const login of ["github-actions[bot]", "fixdings[bot]", "dependabot[bot]", "fixdings-releaser[bot]"]) {
    const botPr = { author: "NONE", pr_author_login: login, pr_head_ref: "feature/x" };
    assert.equal(run({ ...botPr, REPO_PRIVATE: "true" }), "merge", `${login} is trusted in a private repo, from any branch`);
    assert.equal(run({ ...botPr, REPO_PRIVATE: "" }), "needs-human outsider", `${login} stops in a repo whose visibility is unread`);
  }
  for (const login of ["github-actions[bot]", "fixdings[bot]"]) {
    assert.equal(run({ author: "NONE", pr_author_login: login, pr_head_ref: "feature/x", REPO_PRIVATE: "false" }), "needs-human outsider",
      `${login} stops in a public repo`);
  }
  for (const login of ["fixdings-releaser[bot]", "fixdings-approval[bot]", "dependabot[bot]"]) {
    assert.equal(run({ author: "NONE", pr_author_login: login, pr_head_ref: "feature/x", REPO_PRIVATE: "false", GATE_BOT: "" }), "merge",
      `${login} is trusted in a public repo too`);
  }
  assert.equal(run({ author: "NONE", pr_author_login: "github-actions[bot]", GATE_BOT: "github-actions[bot]", REPO_PRIVATE: "false" }),
    "needs-human outsider", "the gate's bot is not trusted in a public repo, where it may be GITHUB_TOKEN's");
  assert.equal(run({ author: "NONE", pr_author_login: "other[bot]", GATE_BOT: "other[bot]", REPO_PRIVATE: "true" }), "merge",
    "the gate's bot is whichever app the caller passed in");
  for (const pr_author_login of ["renovate[bot]", "jane-doe", ""]) {
    assert.equal(run({ author: "NONE", pr_author_login, REPO_PRIVATE: "true" }), "needs-human outsider",
      `${pr_author_login || "(unread login)"} is an outsider even in a private repo`);
  }
  assert.equal(run({ author: "NONE", pr_author_login: "", GATE_BOT: "", REPO_PRIVATE: "true" }), "needs-human outsider",
    "an unread login never matches an empty bot name");
  assert.equal(run({ ...claudePr, hits: ".github/workflows/x.yml" }), "needs-human sensitive-approve", "a sensitive path still stops it");
  // 2.10: a failed run, and a successful one with no single verdict.
  assert.equal(run({ RUN_CONCLUSION: "failure", verdicts: "" }), "review-failed run");
  // review.yml fails a BLOCKING round on purpose: that red run is the rounds', not a failed review.
  assert.equal(run({ RUN_CONCLUSION: "failure", verdicts: "VERDICT: BLOCKING 2" }), "skip blocking", "a red BLOCKING round is skipped");
  assert.equal(run({ RUN_CONCLUSION: "failure", verdicts: "VERDICT: BLOCKING 2", changes: "1" }), "changes-requested",
    "a red BLOCKING round keeps a green one's precedence");
  for (const verdicts of ["VERDICT: CLEAN", "VERDICT: BLOCKING 1\nVERDICT: BLOCKING 1", "VERDICT: CLEAN\nVERDICT: BLOCKING 1"]) {
    assert.equal(run({ RUN_CONCLUSION: "failure", verdicts }), "review-failed run", `a red run with ${JSON.stringify(verdicts)} failed`);
  }
  assert.equal(run({ verdicts: "" }), "review-failed verdict", "no verdict is no longer a quiet skip");
  assert.equal(run({ verdicts: "VERDICT: CLEAN\nVERDICT: BLOCKING 1" }), "review-failed verdict", "two verdicts are none");
  // 2.2 before 2.10: a stale failed run gets no label, whatever else is wrong with it.
  for (const stale of [{ pr_head: "moved" }, { pr_state: "closed" }, { pr_draft: "true" }, { pr_base: "release" }]) {
    assert.equal(run({ ...stale, RUN_CONCLUSION: "failure", verdicts: "" }), "skip stale", `stale ${JSON.stringify(stale)}`);
    assert.equal(run({ ...stale, failed: "reviews", author: "NONE", hits: "x" }), "skip stale",
      "a stale run skips even past a failed read or an outsider");
  }
  // 25 · Req 6.1–6.2: a member's PR into its group branch (D-99) is decided like one into the
  // default branch; any other base is still stale.
  assert.equal(run({ pr_base: "group/foo" }), "merge", "a clean PR into group/* merges");
  assert.equal(run({ pr_base: "release" }), "skip stale", "a non-group, non-default base stays stale");
  // 2.11: a human change request stops a CLEAN verdict.
  assert.equal(run({ changes: "1" }), "changes-requested");
  // 2.12: a failed read stops — but the PR read decides staleness, so its failure alone cannot wait for it.
  assert.equal(run({ failed: "reviews" }), "gate-error reviews");
  assert.equal(run({ failed: "pull-request", pr_state: "", pr_draft: "", pr_head: "", pr_base: "" }), "gate-error pull-request");
  // The other stops, and their precedence: an edited review workflow explains a missing verdict
  // (the action skips such a PR while its run passes), so it is reported first.
  assert.equal(run({ wf_changed: "yes", verdicts: "" }), "needs-human workflow");
  assert.equal(run({ wf_changed: "yes", RUN_CONCLUSION: "failure" }), "needs-human workflow");
  // An edited review workflow never merges; a trusted author's clean round is approved, so a person
  // can merge where an approval is required and the author cannot give it.
  assert.equal(run({ wf_changed: "yes" }), "needs-human workflow-approve", "clean + edited review workflow: approve, no merge");
  for (const over of [{ author: "NONE" }, { verdicts: "VERDICT: BLOCKING 2" }, { verdicts: "VERDICT: CLEAN\nVERDICT: CLEAN" }, { changes: "1" }]) {
    assert.equal(run({ wf_changed: "yes", ...over }), "needs-human workflow", `no approval for ${JSON.stringify(over)}`);
  }
  // pulls/files stops at 3000: a list shorter than the PR's changed_files may hide the workflow
  // or a sensitive path, so it fails safe — and before either check, which it would make a guess.
  assert.equal(run({ nfiles: "3000", pr_files: "3400" }), "needs-human toomany");
  assert.equal(run({ nfiles: "3000", pr_files: "3400", wf_changed: "", hits: "" }), "needs-human toomany");
  // A sensitive path never merges; a clean review of it is approved for a person to merge.
  assert.equal(run({ hits: ".github/x.yml" }), "needs-human sensitive-approve", "clean + sensitive: approve, no merge");
  for (const over of [{ RUN_CONCLUSION: "failure" }, { verdicts: "" }, { verdicts: "VERDICT: BLOCKING 2" },
    { verdicts: "VERDICT: CLEAN\nVERDICT: CLEAN" }, { changes: "1" }]) {
    assert.equal(run({ hits: ".github/x.yml", ...over }), "needs-human sensitive", `no approval for ${JSON.stringify(over)}`);
  }
  assert.equal(run({ hits: ".github/x.yml", author: "NONE" }), "needs-human outsider", "an outsider is never approved");
  assert.equal(run({ hits: ".github/x.yml", wf_changed: "yes" }), "needs-human workflow-approve", "an edited review workflow is reported first, still never merged");
  assert.equal(run({ verdicts: "VERDICT: BLOCKING 2" }), "skip blocking", "BLOCKING is the review rounds' to handle");
  // Every outcome is merge, skip, or one of the stop tokens.
  for (const over of [{ author: "NONE" }, { RUN_CONCLUSION: "failure" }, { changes: "2" }, { failed: "changed-files" }]) {
    assert.ok(STOP_TOKENS.includes(token(over)), `${run(over)} is not a § 4 token`);
  }
});

// 26 · Req 5.1–5.4: a land PR — head `group/<g>`, base the default branch — squashes with its
// `## Members` section as the commit body, so `git log` on main leads back to every member's PRs.
// Without the section the gate merges nothing; any other PR keeps GitHub's default squash.
test("the gate stops a land PR with no ## Members section, after every other stop (26 · Req 5.2, 5.4)", () => {
  const decide = decideFn();
  const run = (over) => {
    const r = runFn(decide, "decide", { ...CLEAN_FACTS, ...over });
    assert.equal(r.status, 0, `decide failed:\n${r.err}`);
    return r.out.trim();
  };
  assert.equal(run({ is_land: "yes", members: "" }), "needs-human members", "a land PR with no section is not merged");
  assert.equal(run({ is_land: "yes", members: " \n\t\n" }), "needs-human members", "a blank section is none");
  assert.equal(run({ is_land: "yes", members: "| a |" }), "merge", "a land PR with its member list merges");
  assert.equal(run({ is_land: "", members: "" }), "merge", "any other PR needs no section (5.3)");
  assert.equal(run({ is_land: "yes", members: "", verdicts: "VERDICT: BLOCKING 1" }), "skip blocking",
    "the members stop comes after every existing stop — a blocking round is the rounds' to handle");
  assert.equal(run({ is_land: "yes", members: "", pr_head: "moved" }), "skip stale", "staleness still first");
  assert.equal(run({ is_land: "yes", failed: "land-body" }), "gate-error land-body", "a failed body read is a gate error (5.4)");
});

test("the gate reads a land PR's head ref and body, and squashes it with its member list (26 · Req 5.1, 5.3, 5.4)", () => {
  const script = mergeScript();
  assert.match(script, /--jq '\[[^\]]*\.head\.ref[^\]]*\] \| @tsv'\) \|\| fail pull-request/, "read 1 carries .head.ref");
  assert.match(script, /gh api "repos\/\$GH_REPO\/pulls\/\$PR" --jq \.body\) \|\| fail land-body/, "the land body read fails as land-body");
  assert.match(collapsed(script), /case "\$pr_head_ref" in group\/\*\) \[ "\$pr_base" = "\$DEFAULT_BRANCH" \] && is_land=yes/,
    "a land PR is head group/*, base the default branch — a member PR into group/* is not one");
  const land = script.match(/gh pr merge "\$PR" --squash --match-head-commit "\$HEAD_SHA" --subject "feat\(group\): \$\{pr_head_ref#group\/\} \(#\$PR\)" --body-file "\$body_file"/);
  assert.ok(land, "the land merge sets the subject feat(group): <g> (#<PR>) and the member list as body");
  assert.match(script, /merge_cmd=\(gh pr merge "\$PR" --squash --match-head-commit "\$HEAD_SHA"\)/, "any other PR keeps the default squash (5.3)");
  assert.match(script, /"needs-human members"\)\n\s*needs_human needs-human "the land PR has no ## Members section"/, "the members stop posts a needs-human comment");
  // The section extractor: heading to the next `## `, CRLF-safe.
  const prog = shellVar(script, "MEMBERS_AWK");
  const members = (body) => {
    const r = spawnSync("awk", [prog], { input: body, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const body = "What.\n\n- a\n\n## Members\n\n| M | P |\n|---|---|\n| 01-x | #1 |\n\nSynced with main at abc.\n## Key decisions\n- k\n";
  assert.equal(members(body), "\n| M | P |\n|---|---|\n| 01-x | #1 |\n\nSynced with main at abc.\n");
  assert.equal(members(body.replace(/\n/g, "\r\n")), members(body), "a CRLF body reads the same");
  assert.equal(members("## Key decisions\n- k\n"), "", "no section, nothing");
  assert.equal(members("## Membership\nx\n"), "", "only the exact heading");
});

test("every needs-human comment opens with its token and says what to do (Req 2.8)", () => {
  const script = mergeScript();
  const body = shellFn(script, "comment_body");
  // Design § 3's "What the comment tells the user" table, row by row.
  const TODO = {
    "needs-human": /review the listed paths or the author's change yourself; merge it, or push and play/i,
    // A re-run keeps the run's resolved workflow SHA, so a fixed release needs a fresh run (#34).
    "review-failed": /open the review run .*; fix the cause and re-run it, then play\. .*re-run keeps the workflow version.*push to the branch, or close and reopen the PR/i,
    "merge-refused": /fix the named check or refusal, then play/i,
    // A base that moved since the review: the author's watch merges it in; a hand-made PR's author does.
    "conflict": /^\*\*What to do:\*\* Merge the base in and push; an agent's watch does this itself, a hand-made PR needs you\.$/m,
    "changes-requested": /answer the reviewer's request, push, then play/i,
    "gate-error": /re-run the gate run .*, or merge it yourself/i,
  };
  for (const tok of STOP_TOKENS) {
    const r = runFn(body, `comment_body ${tok} "something went wrong" "the detail"`, {});
    assert.equal(r.status, 0, r.err);
    const lines = r.out.split("\n");
    assert.equal(lines[0], `**Not merged: ${tok} — something went wrong.**`, "the opener watch-pr reads (3.2)");
    assert.ok(lines.includes("the detail"), "the detail follows the opener");
    assert.match(r.out, TODO[tok], `${tok}'s what-to-do line`);
  }
  assert.notEqual(runFn(body, 'comment_body needs_human "x" ""', {}).status, 0, "a token outside the six is refused, not posted");
  // Every stop the script posts uses one of the six tokens.
  const calls = [...script.matchAll(/^\s*needs_human (\S+) /gm)].map((m) => m[1]);
  assert.ok(calls.length >= 8, `expected a needs_human call per stop, found ${calls.length}`);
  for (const c of calls) assert.ok(STOP_TOKENS.includes(c), `needs_human ${c} is not a § 4 token`);
  assert.deepEqual(new Set(calls), new Set(STOP_TOKENS), "every token has a stop that posts it");
});

test("the gate reads each reviewer's latest decision, ignoring comments (Req 2.11)", () => {
  const script = mergeScript();
  const prog = shellVar(script, "REVIEWS_JQ");
  assert.match(script, /gh api --paginate "repos\/\$GH_REPO\/pulls\/\$PR\/reviews\?per_page=100"/);
  const rv = (id, login, state, author_association = "MEMBER") => ({ id, user: { login }, state, author_association });
  const changes = (...pages) => {
    const r = spawnSync("jq", ["-s", prog], { input: pages.map((p) => JSON.stringify(p)).join("\n"), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return Number(r.stdout.trim());
  };
  assert.equal(changes([]), 0);
  assert.equal(changes(), 0,"no page at all is no change request");
  assert.equal(changes([rv(1, "a", "CHANGES_REQUESTED"), rv(2, "a", "APPROVED")]), 0, "a later approval supersedes");
  assert.equal(changes([rv(1, "a", "CHANGES_REQUESTED"), rv(2, "a", "COMMENTED")]), 1, "a later comment does not");
  assert.equal(changes([rv(1, "a", "DISMISSED")]), 0, "a dismissed request is no request");
  // As GitHub's own reviewDecision: only a reviewer with write access decides.
  assert.equal(changes([rv(1, "x", "CHANGES_REQUESTED", "CONTRIBUTOR"), rv(2, "y", "CHANGES_REQUESTED", "NONE")]), 0,
    "an outsider's change request does not stop the merge");
  for (const assoc of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    assert.equal(changes([rv(1, "a", "CHANGES_REQUESTED", assoc)]), 1, `${assoc}'s change request stops`);
  }
  assert.equal(changes([rv(1, "a", "APPROVED")], [rv(5, "a", "CHANGES_REQUESTED"), rv(6, "b", "CHANGES_REQUESTED")]), 2,
    "across pages, per reviewer");
});

test("every gh read in the gate is checked, and the comment read pages from run_started_at (Req 2.12)", () => {
  const script = mergeScript();
  // A read wrapped in `timeout` is still a gh read.
  for (const line of script.split("\n").filter((l) => /\$\((?:timeout \S+ )?gh /.test(l))) {
    assert.ok(/\|\| fail [a-z-]+$/.test(line) || /^\s*(?:if|elif) /.test(line),
      `this gh read is unchecked, so a failure kills the job under bash -e instead of stopping gate-error:\n    ${line.trim()}`);
  }
  // The issue-comments endpoint ignores sort/direction, so one unpaged read is the OLDEST 100.
  const lib = readWorkflow(`${ACTIONS_DIR}lib/run-comment.sh`);
  assert.match(lib, /gh api --paginate "repos\/\$1\/issues\/\$2\/comments\?per_page=100\$\{4:\+&since=\$4\}"/);
  assert.match(script, /comment=\$\(run_comment "\$GH_REPO" "\$PR" "\$RUN_ID" "\$RUN_STARTED_AT"\) \|\| fail review-comment/,
    "the gate reads the comment from the run's start, and a failed read is a gate-error stop");
  assert.doesNotMatch(lib + script, /sort=created|direction=desc/, "the endpoint ignores them; they only suggest an order it never gives");
});

// The gate, the fixer and the verify step must pick the same tracking comment for one run, so the
// selection lives once, in actions/lib/run-comment.sh — a copy that drifted is how the verify step
// came to read the oldest 100 comments while the gate paged them.
test("the four readers of a review's tracking comment share one selection", () => {
  for (const a of ["auto-merge", "followups", "review-fix-round", "review-verify"]) {
    const src = actionScript(a);
    assert.match(src, /^\. "\$GITHUB_ACTION_PATH\/\.\.\/lib\/run-comment\.sh"$/m, `${a}: sources the shared selection`);
    assert.match(src, /\brun_comment "/, `${a}: calls it`);
  }
  // Outside actions/lib/, nothing reads the PR's comments or creates the label itself: every
  // action script and every workflow `run:` block.
  const shells = [
    ...ACTIONS.map((a) => [a, actionScript(a)]),
    ...REUSABLE.flatMap((f) => runBlocks(readWorkflow(REUSABLE_DIR + f)).map((b, i) => [`${f} run block #${i + 1}`, b])),
  ];
  for (const [name, src] of shells) {
    assert.doesNotMatch(src, /issues\/[^/\s"]+\/comments/, `${name}: reads the comments itself — a second copy of the selection`);
    assert.doesNotMatch(src, /gh label create/, `${name}: creates the needs-human label itself — use label_needs_human`);
  }
});

// The verify step reads the same endpoint, and read it as one `sort=created&direction=desc` page —
// which the endpoint ignores, so a PR past 100 comments never showed it this run's comment and
// every round failed UNREVIEWED. Run end to end against a fake gh that answers only the URLs the
// gate's read uses, with this run's comment past the first 100.
test("the verify step pages the PR's comments from the attempt's start, as the gate does", () => {
  const script = verifyScript();
  assert.ok(script, "could not find the verify step's run block");
  assert.doesNotMatch(script, /sort=created|direction=desc/, "the endpoint ignores them; they only suggest an order it never gives");
  const STARTED = "2026-10-06T10:00:00Z";
  const old = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, user: { login: "someone" }, created_at: "2026-10-01T00:00:00Z", body: "hi" }));
  const mine = { id: 500, user: { login: "fixdings[bot]" }, created_at: "2026-10-06T10:00:05Z",
    body: "Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\nRound 2 of 3 · VERDICT: CLEAN\n\n### Review checklist\n- [x] read the diff\n\nVERDICT: CLEAN" };
  const fakeGh = [
    "#!/bin/sh",
    'shift; jq=""; url=""; paged=""',
    'while [ $# -gt 0 ]; do case "$1" in --paginate) paged=1 ;; --jq) jq=$2; shift ;; *) url=$1 ;; esac; shift; done',
    "f=\"$FAKE_DIR/api/$(printf '%s' \"$url\" | tr -c 'A-Za-z0-9' '_')\"",
    '[ -f "$f" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }',
    // As the API: one page of 100 unless --paginate, so dropping it loses what lies past the first page.
    `[ -n "$paged" ] || { jq 'if type == "array" then .[0:100] else . end' "$f" > "$f.page"; f="$f.page"; }`,
    'if [ -n "$jq" ]; then exec jq -r "$jq" "$f"; else cat "$f"; fi',
  ].join("\n");
  const verify = (fixtures) => {
    const dir = mkdtempSync(join(tmpdir(), "verify-"));
    try {
      writeFileSync(join(dir, "gh"), fakeGh);
      chmodSync(join(dir, "gh"), 0o755);
      mkdirSync(join(dir, "api"));
      for (const [url, v] of Object.entries(fixtures)) writeFileSync(join(dir, "api", url.replace(/[^A-Za-z0-9]/g, "_")), JSON.stringify(v));
      return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail"], {
        input: script, encoding: "utf8", cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GITHUB_ACTION_PATH: actionPath("review-verify"), GH_TOKEN: "x", REPO: "o/r", PR: "7", RUN_ID: "99",
          REVIEW_OUTCOME: "success", GITHUB_WORKFLOW_REF: "o/r/.github/workflows/claude-code-review.yml@refs/pull/7/merge",
          EXECUTION_FILE: "", ROUND_N: "2", ROUND_BUDGET: "3" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const ok = verify({ "repos/o/r/actions/runs/99": { run_started_at: STARTED },
    [`repos/o/r/issues/7/comments?per_page=100&since=${STARTED}`]: [mine] });
  assert.equal(ok.status, 0, `a finished review must pass:\n${ok.stdout}${ok.stderr}`);
  // No start time: every page, unfiltered — the comment past the first 100 is still found.
  const unread = verify({ "repos/o/r/issues/7/comments?per_page=100": [...old, mine] });
  assert.equal(unread.status, 0, `with no start time every page is read:\n${unread.stdout}${unread.stderr}`);
  assert.match(unread.stdout, /::warning::Could not read run 99's start time/);
});

// The whole run block end to end, against a fake `gh` answering from fixture files: what the
// unit fixtures above cannot show — that a failed read STOPS rather than dies under `bash -e`,
// that a stale run leaves no trace, and that no PR-controlled text reaches the log.
test("the gate end to end against a fake gh (Req 2.8, 2.10, 2.12)", () => {
  const script = mergeScript();
  const key = (url) => url.replace(/[^A-Za-z0-9]/g, "_");
  const STARTED = "2026-10-06T10:00:00Z";
  const WF = ".github/workflows/claude-code-review.yml";
  const EVIL = ".github/::warning::pwned $(touch pwned).yml";
  const base = {
    "repos/o/r/pulls/7": { state: "open", draft: false, head: { sha: "abc" }, base: { ref: "main" }, author_association: "MEMBER",
      changed_files: 1 },
    "repos/o/r/pulls/7/files?per_page=100": [{ filename: "src/a.js" }],
    "repos/o/r/pulls/7/reviews?per_page=100": [],
    "repos/o/r/branches/spec/30-x": { protected: false },
    "repos/o/r/branches/group/foo": { protected: false },
    "repos/o/r/branches/release": { protected: true },
    [`repos/o/r/issues/7/comments?per_page=100&since=${STARTED}`]: [
      { id: 1, user: { login: "fixdings[bot]" }, created_at: "2026-10-06T10:00:05Z",
        body: "Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\nVERDICT: CLEAN" },
    ],
  };
  const fakeGh = [
    "#!/bin/sh",
    'echo "$*" >> "$FAKE_DIR/calls"',
    'case "$1" in',
    "  api)",
    // As real gh: a field without `-X` makes the call a POST, so a stray `-f` on a read is caught.
    '    shift; jq=""; url=""; method=""; paged=""',
    '    fields=""; while [ $# -gt 0 ]; do case "$1" in --paginate) paged=1 ;; --jq) jq=$2; shift ;; -X) method=$2; shift ;; -f|-F|--field|--raw-field) fields="$fields $2"; shift ;; *) url=$1 ;; esac; shift; done',
    '    [ -n "$method" ] || { [ -n "$fields" ] && method=POST || method=GET; }',
    "    f=\"$FAKE_DIR/api/$(printf '%s' \"$url\" | tr -c 'A-Za-z0-9' '_')\"",
    // The gate's approval: recorded with its fields, or refused when FAKE_APPROVE_FAIL is set.
    '    if [ "$method" = POST ]; then [ -n "$FAKE_APPROVE_FAIL" ] && { echo "gh: GitHub Actions is not permitted to approve pull requests. (HTTP 422)" >&2; exit 1; }; echo "$url$fields" >> "$FAKE_DIR/approved"; exit 0; fi',
    // The gate's dismissal of its own stale approval: recorded, or refused when FAKE_DISMISS_FAIL is set.
    '    if [ "$method" = PUT ]; then [ -n "$FAKE_DISMISS_FAIL" ] && { echo "gh: HTTP 422" >&2; exit 1; }; echo "$url" >> "$FAKE_DIR/dismissed"; exit 0; fi',
    // 31 · step 10's branch delete: recorded, or refused when the test marks it `.delfail`.
    // `.delgone` plays the branch delete-branch-on-merge removed first: as real gh, the body goes to
    // stdout with no newline, the summary to stderr.
    '    if [ "$method" = DELETE ]; then [ -f "$f.delfail" ] && { printf "%s" \'{"message":"Server Error","status":"502"}\'; echo "gh: Server Error (HTTP 502)" >&2; exit 1; }; [ -f "$f.delgone" ] && { printf "%s" \'{"message":"Reference does not exist","status":"422"}\'; echo "gh: Reference does not exist (HTTP 422)" >&2; exit 1; }; echo "$url" >> "$FAKE_DIR/deleted"; exit 0; fi',
    '    [ -f "$f.fail" ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }',
    '    [ -f "$f" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }',
    `    [ -n "$paged" ] || { jq 'if type == "array" then .[0:100] else . end' "$f" > "$f.page"; f="$f.page"; }`,
    '    if [ -n "$jq" ]; then exec jq -r "$jq" "$f"; else cat "$f"; fi ;;',
    "  pr)",
    '    case "$2" in',
    '      comment) while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/comment"; shift; done ;;',
    '      edit) echo labelled >> "$FAKE_DIR/labels" ;;',
    // `--watch` reports by exit code alone. The `--json` read prints the list and exits 0 whatever
    // the checks say (gh 2.101); FAKE_CHECKS_JSON_RC plays a gh that returns the plain codes.
    "      checks)",
    '        case "$*" in *--watch*) exit "${FAKE_CHECKS:-0}" ;; esac',
    '        [ -n "$FAKE_CHECKS_FAIL" ] && { echo "$FAKE_CHECKS_FAIL" >&2; exit 1; }',
    '        printf "%s" "$FAKE_CHECKS_JSON"; exit "${FAKE_CHECKS_JSON_RC:-0}" ;;',
    // FAKE_MERGE_ERRS: the nth merge call fails with its nth line, and one past the last succeeds.
    '      merge) n=$(cat "$FAKE_DIR/mergecalls" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_DIR/mergecalls"',
    '        err=$(printf "%s\\n" "$FAKE_MERGE_ERRS" | sed -n "${n}p"); [ -n "$FAKE_MERGE_ERRS" ] && [ -n "$err" ] && { echo "$err" >&2; exit 1; }',
    '        [ -n "$FAKE_MERGE_FAIL" ] && { echo "gh: At least 1 approving review is required (HTTP 405)" >&2; exit 1; }; echo merged > "$FAKE_DIR/merged"; while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/mergebody"; shift; done ;;',
    // 31 · step 10's base check: how many open PRs target the head branch.
    '      list) [ -n "$FAKE_BASED_FAIL" ] && { echo "gh: HTTP 502" >&2; exit 1; }; printf "%s\\n" "${FAKE_BASED:-0}" ;;',
    "      view)",
    // Step 8b's read of why a merge was refused: the nth read answers FAKE_MERGE_STATE's nth
    // line, and every read past the last line answers the last, as a state GitHub settled on.
    // A retry's read of whether the failed merge went through after all.
    // FAKE_PR_STATE: the nth state read answers its nth line, and every read past the last answers the last.
    '        case "$*" in *"--json state"*) n=$(cat "$FAKE_DIR/prstatereads" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_DIR/prstatereads"',
    '          line=$(printf "%s\\n" "${FAKE_PR_STATE:-OPEN}" | sed -n "${n}p"); [ -n "$line" ] || line=$(printf "%s\\n" "${FAKE_PR_STATE:-OPEN}" | tail -n 1)',
    '          printf "%s\\n" "$line"; exit ;; esac',
    '        case "$*" in *mergeable*)',
    '          [ -n "$FAKE_STATE_FAIL" ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }',
    '          n=$(cat "$FAKE_DIR/statereads" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_DIR/statereads"',
    '          line=$(printf "%s\\n" "$FAKE_MERGE_STATE" | sed -n "${n}p"); [ -n "$line" ] || line=$(printf "%s\\n" "$FAKE_MERGE_STATE" | tail -n 1)',
    '          jq=""; while [ $# -gt 0 ]; do [ "$1" = --jq ] && jq=$2; shift; done',
    '          printf "%s" "$line" | jq -r "$jq"; exit ;;',
    "        esac",
    // Step 9's read of the issues the PR closes: FAKE_LINKED is the PR's JSON.
    '        [ -n "$FAKE_LINKED_FAIL" ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }',
    '        jq=""; while [ $# -gt 0 ]; do [ "$1" = --jq ] && jq=$2; shift; done',
    '        printf "%s" "$FAKE_LINKED" | jq -r "$jq" ;;',
    "    esac ;;",
    "  issue)",
    // An issue the gate would create: the body is recorded and a URL printed, as gh does.
    '    if [ "$2" = create ]; then while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/issue"; shift; done; echo "https://github.com/o/r/issues/900"; exit 0; fi',
    '    [ "$2" = close ] || exit 0',
    '    [ "$3" = "$FAKE_CLOSE_FAIL" ] && { echo "gh: HTTP 403" >&2; exit 1; }',
    '    echo "$3" >> "$FAKE_DIR/closed" ;;',
    "esac",
  ].join("\n");
  const gate = ({ over = {}, fail = [], conclusion = "success", checks = "0", sensitive = "",
    checksJson = [{ name: "review", bucket: "pass" }], checksFail = "", checksJsonRc = "0",
    linked = [], linkedFail = false, closeFail = "", headBranch = "spec/30-x", based = "0", basedFail = false, delFail = false, delGone = false, repoPrivate = "", approveFail = false, mergeFail = false, mergeErrors = [], prState = "OPEN", dismissFail = false, gateBot = "",
    mergeState = [{ mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" }], stateFail = false } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "gate-"));
    try {
      writeFileSync(join(dir, "gh"), fakeGh);
      chmodSync(join(dir, "gh"), 0o755);
      // `timeout` is GNU coreutils (on the runner, not on macOS): record the limit, run the rest.
      writeFileSync(join(dir, "timeout"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$FAKE_DIR/timeouts"; shift; exec "$@"\n');
      chmodSync(join(dir, "timeout"), 0o755);
      // Step 8b's wait between reads of an UNKNOWN merge state: recorded, not slept.
      writeFileSync(join(dir, "sleep"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$FAKE_DIR/sleeps"\n');
      chmodSync(join(dir, "sleep"), 0o755);
      mkdirSync(join(dir, "api"));
      for (const [url, v] of Object.entries({ ...base, ...over })) {
        if (v !== undefined) writeFileSync(join(dir, "api", key(url)), JSON.stringify(v));
      }
      for (const url of fail) writeFileSync(join(dir, "api", key(url) + ".fail"), "");
      if (delFail) writeFileSync(join(dir, "api", key(`repos/o/r/git/refs/heads/${headBranch}`) + ".delfail"), "");
      if (delGone) writeFileSync(join(dir, "api", key(`repos/o/r/git/refs/heads/${headBranch}`) + ".delgone"), "");
      const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail"], {
        input: script, encoding: "utf8", cwd: dir,
        env: {
          PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GITHUB_ACTION_PATH: actionPath("auto-merge"), TMPDIR: dir, GH_TOKEN: "x", GH_REPO: "o/r", PR: "7",
          HEAD_SHA: "abc", RUN_ID: "99", RUN_STARTED_AT: STARTED, RUN_CONCLUSION: conclusion, REVIEW_WORKFLOW: WF,
          DEFAULT_BRANCH: "main", REVIEW_SENSITIVE_PATHS: sensitive, GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "123",
          FAKE_CHECKS: checks, FAKE_CHECKS_JSON: typeof checksJson === "string" ? checksJson : JSON.stringify(checksJson), FAKE_CHECKS_FAIL: checksFail,
          FAKE_CHECKS_JSON_RC: checksJsonRc,
          FAKE_LINKED: JSON.stringify({ closingIssuesReferences: linked.map(([repo, number]) => {
            const [login, name] = repo.split("/");
            return { number, repository: { name, owner: { login } } };
          }) }),
          FAKE_LINKED_FAIL: linkedFail ? "1" : "", FAKE_CLOSE_FAIL: closeFail,
          HEAD_BRANCH: headBranch, REPO_PRIVATE: repoPrivate, FAKE_BASED: based, FAKE_BASED_FAIL: basedFail ? "1" : "",
          FAKE_APPROVE_FAIL: approveFail ? "1" : "", FAKE_MERGE_FAIL: mergeFail ? "1" : "",
          FAKE_MERGE_ERRS: mergeErrors.join("\n"), FAKE_PR_STATE: prState,
          FAKE_DISMISS_FAIL: dismissFail ? "1" : "", GATE_BOT: gateBot,
          FAKE_MERGE_STATE: mergeState.map((s) => JSON.stringify(s)).join("\n"), FAKE_STATE_FAIL: stateFail ? "1" : "",
        },
      });
      const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
      return { status: r.status, log: r.stdout + r.stderr, comment: read("comment"), labels: read("labels"),
        merged: read("merged") !== "", mergeBody: read("mergebody"), pwned: existsSync(join(dir, "pwned")), timeout: read("timeouts"), calls: read("calls"),
        closed: read("closed").split("\n").filter(Boolean), deleted: read("deleted").split("\n").filter(Boolean), issue: read("issue"),
        approved: read("approved").split("\n").filter(Boolean), dismissed: read("dismissed").split("\n").filter(Boolean),
        stateReads: Number(read("statereads") || 0), mergeCalls: Number(read("mergecalls") || 0), sleeps: read("sleeps").split("\n").filter(Boolean) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const clean = gate();
  assert.equal(clean.status, 0, clean.log);
  assert.ok(clean.merged && !clean.comment && !clean.labels, `a clean PR merges quietly:\n${clean.log}`);
  assert.deepEqual(clean.closed, [], "no linked issue, nothing closed");
  assert.ok(!/--subject|--body-file/.test(clean.calls) && !clean.mergeBody, "any other PR keeps GitHub's default squash (26 · Req 5.3)");

  // The gate approves the reviewed commit, pinned by commit_id, before it merges — so a repo
  // that requires an approval can merge. A refused approval is a warning; a refused merge after
  // it names the Actions setting.
  assert.equal(clean.approved.length, 1, `one approval:\n${clean.log}`);
  assert.match(clean.approved[0], /^repos\/o\/r\/pulls\/7\/reviews event=APPROVE commit_id=abc /, clean.approved[0]);
  assert.ok(clean.calls.indexOf("reviews -f event=APPROVE") < clean.calls.indexOf("pr merge"), "the approval comes before the merge");
  const unapproved = gate({ approveFail: true });
  assert.ok(unapproved.status === 0 && unapproved.merged && !unapproved.labels, `a repo at 0 approvals merges anyway:\n${unapproved.log}`);
  assert.match(unapproved.log, /::warning::Could not approve PR #7\./);
  const needsApproval = gate({ approveFail: true, mergeFail: true });
  assert.ok(!needsApproval.merged && needsApproval.labels, needsApproval.log);
  assert.match(needsApproval.comment, /^\*\*Not merged: merge-refused — the merge was refused\.\*\*\n[\s\S]*Allow GitHub Actions to create and approve pull requests/);
  const refusedMerge = gate({ mergeFail: true });
  assert.ok(!refusedMerge.merged && !/approve pull requests/.test(refusedMerge.comment), "an approved PR's refusal does not blame the setting");
  assert.deepEqual(gate({ checks: "1", checksJson: [{ name: "lint", bucket: "fail" }] }).approved, [], "a stop approves nothing");

  // Step 8b: a merge refused because the base moved since the review (another PR landed) is
  // `conflict`, still labelled — a hand-made PR nobody watches must not be missed. GitHub computes
  // `mergeable` lazily, so UNKNOWN is read again, a bounded few times, a short wait apart.
  const MERGE_REFUSED_OPENER = "**Not merged: merge-refused — the merge was refused.**";
  const CONFLICT_OPENER = "**Not merged: conflict — the base moved since the review.**";
  const state = (mergeable, mergeStateStatus) => ({ mergeable, mergeStateStatus });
  const stateTries = Number(script.match(/^\s*state_tries=(\d+)$/m)?.[1]);
  const stateWait = script.match(/^\s*state_wait_seconds=(\d+)$/m)?.[1];
  assert.ok(stateTries > 1 && (stateTries - 1) * Number(stateWait) <= 60, `a bounded, brief re-poll: ${stateTries} reads, ${stateWait}s apart`);
  assert.doesNotMatch(clean.calls, /mergeable/, "a merge that went through reads no merge state");
  for (const [what, mergeState] of [
    ["a conflict", [state("CONFLICTING", "DIRTY")]],
    ["a head behind a base that must be up to date", [state("MERGEABLE", "BEHIND")]],
    ["a conflict GitHub computed on a later read", [state("UNKNOWN", "UNKNOWN"), state("UNKNOWN", "UNKNOWN"), state("CONFLICTING", "DIRTY")]],
  ]) {
    const r = gate({ mergeFail: true, mergeState });
    assert.equal(r.status, 0, r.log);
    assert.ok(!r.merged && r.labels, `${what} keeps the needs-human label:\n${r.log}`);
    assert.equal(r.comment.split("\n")[0], CONFLICT_OPENER, `${what}:\n${r.comment}`);
    const { mergeable, mergeStateStatus } = mergeState.at(-1);
    assert.ok(r.comment.includes(`\`mergeable: ${mergeable}\`, \`mergeStateStatus: ${mergeStateStatus}\``), `the comment names the state read:\n${r.comment}`);
    assert.match(r.comment, /^\*\*What to do:\*\* Merge the base in and push; an agent's watch does this itself, a hand-made PR needs you\.$/m);
    assert.ok(r.comment.includes("actions/runs/123"), "the comment links the gate run");
    assert.equal(r.stateReads, mergeState.length, `read again only while UNKNOWN:\n${r.calls}`);
    assert.deepEqual(r.sleeps, Array(mergeState.length - 1).fill(stateWait), "a wait between reads, none after the last");
  }
  // UNKNOWN for good: the reads stop at their bound, and it stays merge-refused.
  const unknown = gate({ mergeFail: true, mergeState: [state("UNKNOWN", "UNKNOWN")] });
  assert.equal(unknown.comment.split("\n")[0], MERGE_REFUSED_OPENER, unknown.comment);
  assert.ok(unknown.labels && !unknown.merged, unknown.log);
  assert.equal(unknown.stateReads, stateTries, "the re-poll is bounded");
  assert.deepEqual(unknown.sleeps, Array(stateTries - 1).fill(stateWait));
  // Any other refusal, or a failed read, is today's merge-refused, unchanged.
  for (const [what, opts] of [
    ["a blocked merge", { mergeState: [state("MERGEABLE", "BLOCKED")] }],
    ["a clean state the merge still refused (unsigned commits, say)", { mergeState: [state("MERGEABLE", "CLEAN")] }],
    ["a failed state read", { stateFail: true }],
  ]) {
    const r = gate({ mergeFail: true, ...opts });
    assert.equal(r.status, 0, r.log);
    assert.equal(r.comment.split("\n")[0], MERGE_REFUSED_OPENER, `${what}:\n${r.comment}`);
    assert.match(r.comment, /^\*\*What to do:\*\* Fix the named check or refusal, then play\.$/m);
    assert.ok(r.labels && !r.merged && r.sleeps.length === 0, `${what}:\n${r.log}`);
  }

  // A transient GitHub failure of the merge call is retried, a bounded few times with a growing
  // wait; a real refusal is not. After the last try it is today's merge-refused, naming the error.
  const mergeTries = Number(script.match(/^merge_tries=(\d+)$/m)?.[1]);
  const mergeWait = Number(script.match(/^merge_wait_seconds=(\d+)$/m)?.[1]);
  const waits = Array.from({ length: mergeTries - 1 }, (_, i) => String(mergeWait * (i + 1)));
  assert.ok(mergeTries >= 2 && waits.reduce((a, w) => a + Number(w), 0) <= 30, `a bounded retry: ${mergeTries} tries, waits ${waits}`);
  const GRAPHQL = "GraphQL: Something went wrong while executing your query on 2026-12-21T00:16:32Z. Please include `3080:DF9E0` when reporting this issue.";
  const retried = gate({ mergeErrors: [GRAPHQL, "gh: Server Error (HTTP 502)"] });
  assert.ok(retried.merged && !retried.comment && !retried.labels, `a transient merge failure is retried and merges:\n${retried.log}`);
  assert.equal(retried.mergeCalls, 3);
  assert.deepEqual(retried.sleeps, waits.slice(0, 2), "a growing wait between tries");
  const mergedAnyway = gate({ mergeErrors: [GRAPHQL], prState: "MERGED" });
  assert.ok(!mergedAnyway.labels && !mergedAnyway.comment && mergedAnyway.mergeCalls === 1, `a failed call that merged is not a refusal, nor retried:\n${mergedAnyway.log}`);
  // The last try may have merged too (a timeout after the write): the state is read once more before the refusal.
  const lastTryMerged = gate({ mergeErrors: Array(mergeTries).fill(GRAPHQL), prState: [...Array(mergeTries - 1).fill("OPEN"), "MERGED"].join("\n") });
  assert.ok(lastTryMerged.status === 0 && !lastTryMerged.labels && !lastTryMerged.comment, `a last try that merged is not a refusal:\n${lastTryMerged.log}`);
  assert.equal(lastTryMerged.mergeCalls, mergeTries);
  assert.match(lastTryMerged.log, /Merged PR #7/);
  for (const error of [GRAPHQL, "gh: Server Error (HTTP 503)", "gh: API rate limit exceeded (HTTP 403)", "gh: You have exceeded a secondary rate limit (HTTP 403)",
    "Post \"https://api.github.com/graphql\": dial tcp: lookup api.github.com: no such host", "gh: Request timed out"]) {
    const r = gate({ mergeErrors: Array(mergeTries).fill(error) });
    assert.equal(r.status, 0, r.log);
    assert.equal(r.mergeCalls, mergeTries, `${error} is tried ${mergeTries} times`);
    assert.ok(!r.merged && r.labels, r.log);
    assert.equal(r.comment.split("\n")[0], MERGE_REFUSED_OPENER, r.comment);
    assert.ok(r.comment.includes(error.replaceAll("`", "").slice(0, 60)), `the comment names the error:\n${r.comment}`);
    assert.deepEqual(r.sleeps, waits);
  }
  for (const error of ["gh: Pull request is not mergeable: the merge commit cannot be cleanly created. (HTTP 405)", "gh: At least 1 approving review is required (HTTP 405)",
    "gh: Head branch was modified. Review and try the merge again. (HTTP 409)", "gh: Required status check \"lint\" is expected. (HTTP 405)", "X-GitHub: HTTP 422 Validation Failed"]) {
    const r = gate({ mergeErrors: [error] });
    assert.equal(r.mergeCalls, 1, `${error} is a refusal, not retried`);
    assert.ok(r.labels && !r.merged && r.sleeps.length === 0, r.log);
    assert.equal(r.comment.split("\n")[0], MERGE_REFUSED_OPENER, r.comment);
  }

  // The gate's approval of an older commit is dismissed whatever it decides about the head —
  // a stop, a BLOCKING skip, or a merge — but never by a stale run, whose HEAD_SHA is not the head.
  // Only the gate's own approvals go: not a human's, not one of the head, not another bot text.
  const REVIEWS = "repos/o/r/pulls/7/reviews?per_page=100";
  const approval = (id, commit_id, login = "github-actions[bot]", body = `The Claude review of ${commit_id} is clean; approved by the auto-merge gate.`) =>
    ({ id, state: "APPROVED", commit_id, user: { login }, body });
  const oldApprovals = { [REVIEWS]: [approval(11, "old"), approval(12, "abc"), approval(13, "old", "alice"), approval(14, "old", "github-actions[bot]", "LGTM")] };
  const blocking = { [`repos/o/r/issues/7/comments?per_page=100&since=${STARTED}`]: [
    { id: 1, user: { login: "fixdings[bot]" }, created_at: "2026-10-06T10:00:05Z",
      body: "Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\nVERDICT: BLOCKING 1" }] };
  const dismissedOf = (r) => r.dismissed.map((u) => u.replace(/^repos\/o\/r\/pulls\/7\/reviews\//, ""));
  for (const [what, opts] of [
    ["a merge", {}],
    ["a BLOCKING skip", { over: blocking }],
    ["a failed review", { conclusion: "failure" }],
    ["an edited review workflow", { over: { "repos/o/r/pulls/7/files?per_page=100": [{ filename: WF }] } }],
    ["a red check", { checks: "1", checksJson: [{ name: "lint", bucket: "fail" }] }],
  ]) {
    const r = gate({ ...opts, over: { ...oldApprovals, ...opts.over } });
    assert.equal(r.status, 0, r.log);
    assert.deepEqual(dismissedOf(r), ["11/dismissals"], `${what} dismisses the gate's stale approval, and only it:\n${r.log}`);
  }
  const moved = gate({ over: { ...oldApprovals, "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], head: { ...base["repos/o/r/pulls/7"].head, sha: "new" } } } });
  assert.deepEqual(moved.dismissed, [], `a stale run dismisses nothing:\n${moved.log}`);
  const refusedDismiss = gate({ over: oldApprovals, dismissFail: true });
  assert.ok(refusedDismiss.status === 0 && refusedDismiss.merged, `a refused dismissal is only a warning:\n${refusedDismiss.log}`);
  assert.match(refusedDismiss.log, /::warning::Could not dismiss the gate's earlier approval 11 on PR #7\./);
  // Acting as a caller's GitHub App, the gate dismisses its app approvals AND the ones GITHUB_TOKEN
  // left before the repo moved to the app — never another app's or a person's.
  const asApp = gate({ gateBot: "fixdings[bot]", over: { [REVIEWS]: [...oldApprovals[REVIEWS], approval(15, "old", "fixdings[bot]"), approval(16, "old", "other[bot]")] } });
  assert.equal(asApp.status, 0, asApp.log);
  assert.deepEqual(dismissedOf(asApp).sort(), ["11/dismissals", "15/dismissals"], `the app's and GITHUB_TOKEN's stale approvals go:\n${asApp.log}`);

  // 26 · Req 5.1–5.2: a land PR (head group/<g>, base main) squashes with its member list.
  const landPr = (body) => ({ "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], head: { sha: "abc", ref: "group/auth" }, body } });
  const land = gate({ over: landPr("Lands auth.\n\n## Members\n\n| 01-a | #1 | #2 | — |\n\nSynced with main at abc.\n\n## Key decisions\n- k\n") });
  assert.ok(land.merged && !land.labels, `a land PR with its member list merges:\n${land.log}`);
  assert.ok(land.calls.includes("--subject feat(group): auth (#7) --body-file"), `the land squash subject:\n${land.calls}`);
  assert.equal(land.mergeBody, "\n| 01-a | #1 | #2 | — |\n\nSynced with main at abc.\n", "the commit body is the section, heading to the next ##");
  const bare = gate({ over: landPr("Lands auth.\n\n## Key decisions\n- k\n") });
  assert.ok(!bare.merged && bare.labels, "a land PR with no ## Members section is not merged");
  assert.match(bare.comment, /^\*\*Not merged: needs-human — the land PR has no ## Members section\.\*\*\n[\s\S]*\/spec-workflow:land auth/);
  const member = gate({ over: { "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], head: { sha: "abc", ref: "group/auth" }, base: { ref: "group/x" } } } });
  assert.ok(member.merged && !/--subject/.test(member.calls), "a PR between group branches is no land PR");

  // Step 9: a GITHUB_TOKEN merge does not close `Closes #n` issues, so the gate closes this repo's.
  const linking = gate({ linked: [["o/r", 12], ["o/r", 13], ["other/repo", 14]] });
  assert.ok(linking.merged, linking.log);
  assert.deepEqual(linking.closed, ["12", "13"], "this repo's linked issues closed; another repo's #14 never");
  const noMerge = gate({ checks: "1", checksJson: [{ name: "lint", bucket: "fail" }], linked: [["o/r", 12]] });
  assert.deepEqual(noMerge.closed, [], "a stop closes nothing");
  // The PR is merged already: a failed read or close is a warning, never a stop or a failed job.
  const unreadLinks = gate({ linked: [["o/r", 12]], linkedFail: true });
  assert.ok(unreadLinks.status === 0 && unreadLinks.merged && !unreadLinks.labels, unreadLinks.log);
  assert.match(unreadLinks.log, /::warning::Could not read the issues PR #7 closes/);
  const refused = gate({ linked: [["o/r", 12], ["o/r", 13]], closeFail: "12" });
  assert.equal(refused.status, 0, refused.log);
  assert.deepEqual(refused.closed, ["13"], "one refused close does not stop the next");
  assert.match(refused.log, /::warning::Could not close issue #12\./);

  // 31 · Step 10 (Req 16.1–16.4): a GITHUB_TOKEN merge skips GitHub's own head-branch delete, so
  // the gate deletes it — never the default or a protected branch, nor one an open PR targets.
  assert.deepEqual(clean.deleted, ["repos/o/r/git/refs/heads/spec/30-x"], `the merged head is deleted:\n${clean.log}`);
  assert.deepEqual(gate({ headBranch: "group/foo" }).deleted, ["repos/o/r/git/refs/heads/group/foo"], "a landed group branch no open PR targets");
  for (const [o, why] of [[{ headBranch: "main" }, "it is the default branch"], [{ headBranch: "release" }, "it is protected"],
    [{ headBranch: "group/foo", based: "2" }, "2 open PR\\(s\\) target it"]]) {
    const g = gate(o);
    assert.ok(g.status === 0 && g.merged && !g.labels && !g.comment && g.deleted.length === 0, `${why}:\n${g.log}`);
    assert.match(g.log, new RegExp(`::notice::Kept branch ${o.headBranch}: ${why}\\.`), g.log);
  }
  // Every failure is a warning, never a stop: the PR is merged.
  for (const [o, re] of [[{ fail: ["repos/o/r/branches/spec/30-x"] }, /::warning::Could not read whether spec\/30-x may be deleted/],
    [{ basedFail: true }, /::warning::Could not read whether spec\/30-x may be deleted/],
    [{ delFail: true }, /::warning::Could not delete branch spec\/30-x/]]) {
    const g = gate(o);
    assert.ok(g.status === 0 && g.merged && !g.labels && !g.comment && g.deleted.length === 0, `${re}:\n${g.log}`);
    assert.match(g.log, re);
    assert.match(g.log, /^::warning::/m, `the warning must start its line to be an annotation:\n${g.log}`);
  }
  // An App-token merge fires delete-branch-on-merge, so the branch can be gone before the read
  // (a 404) or between the read and the delete (a 422): that is done, not a warning.
  for (const o of [{ over: { "repos/o/r/branches/spec/30-x": undefined } }, { delGone: true }]) {
    const g = gate(o);
    assert.ok(g.status === 0 && g.merged && !g.labels && !g.comment && g.deleted.length === 0, `${JSON.stringify(o)}:\n${g.log}`);
    assert.doesNotMatch(g.log, /::warning::/, `an already-deleted branch is no warning:\n${g.log}`);
    assert.match(g.log, /Branch spec\/30-x is already deleted\./, g.log);
  }
  assert.deepEqual(gate({ checks: "1", checksJson: [{ name: "lint", bucket: "fail" }] }).deleted, [], "a stop deletes nothing");

  const broken = gate({ fail: ["repos/o/r/pulls/7/reviews?per_page=100"] });
  assert.equal(broken.status, 0, `a failed read must stop, not kill the job:\n${broken.log}`);
  assert.ok(!broken.merged && broken.labels, "a failed read is a labelled stop");
  assert.match(broken.comment, /^\*\*Not merged: gate-error — .*`reviews`.*\.\*\*\n/, "the comment names the failed read");

  const failed = gate({ conclusion: "failure" });
  assert.match(failed.comment, /^\*\*Not merged: review-failed — /);
  assert.match(failed.comment, /https:\/\/github\.com\/o\/r\/actions\/runs\/99/, "the review run's link");
  assert.ok(failed.labels && !failed.merged);

  // A red BLOCKING round: the review's own comment speaks, the gate says nothing.
  const redBlocking = gate({ conclusion: "failure", over: blocking });
  assert.equal(redBlocking.status, 0, redBlocking.log);
  assert.ok(!redBlocking.comment && !redBlocking.labels && !redBlocking.merged, `a red BLOCKING round is left to the rounds:\n${redBlocking.log}`);

  const stale = gate({ conclusion: "failure", over: { "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], head: { sha: "new" } } } });
  assert.equal(stale.status, 0, stale.log);
  assert.ok(!stale.comment && !stale.labels && !stale.merged, "a stale run leaves no comment, no label, no merge");

  const silent = gate({ over: { [`repos/o/r/issues/7/comments?per_page=100&since=${STARTED}`]: [] } });
  assert.match(silent.comment, /^\*\*Not merged: review-failed — /, "a comment with no verdict is a stop, not a skip");

  // No tracking comment at all is told apart from a wrong verdict count: it names every login the
  // search accepts and points at a review/gate caller version skew, where a re-run cannot help.
  // fixdings/playground PR #2: a v3 review posted as fixdings[bot], a v2 gate read claude[bot].
  const COMMENTS = `repos/o/r/issues/7/comments?per_page=100&since=${STARTED}`;
  const searched = ["CLAUDE_BOT", "ACTIONS_BOT"].map((n) => shellConst(n, readWorkflow(`${ACTIONS_DIR}lib/run-comment.sh`)));
  assert.deepEqual(searched, ["fixdings[bot]", "github-actions[bot]"], "the logins run_comment accepts");
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const NO_COMMENT = new RegExp(`The gate found no review tracking comment by \`${esc(searched[0])}\` or \`${esc(searched[1])}\` for the review run \\(https://github\\.com/o/r/actions/runs/99\\)[\\s\\S]*different versions of fixdings/github-actions`);
  const NO_VERDICT = /The review left no single verdict/;
  // The real round-1 shape: a status line and a trailing verdict line, both CLEAN.
  const realBody = (login) => [{ id: 1, user: { login }, created_at: "2026-10-06T10:00:05Z",
    body: "**Claude finished @someone's task in 2m 14s** —— [View job](https://github.com/o/r/actions/runs/99)\n\n---\n" +
      "Round 1 of 3 · VERDICT: CLEAN\n\n### Review checklist\n- [x] Read the full diff.\n\n### Result\nNothing blocks.\n\n\nVERDICT: CLEAN\n" }];
  const zeroVerdicts = [{ ...base[COMMENTS][0], body: "Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\nReviewing…" }];
  assert.match(silent.comment, /^\*\*Not merged: review-failed — the gate found no review tracking comment\.\*\*/);
  assert.match(silent.comment, NO_COMMENT);
  const otherLogin = gate({ over: { [COMMENTS]: realBody("claude[bot]") } });
  assert.match(otherLogin.comment, NO_COMMENT, `a comment by another login is no tracking comment:\n${otherLogin.comment}`);
  const noVerdict = gate({ over: { [COMMENTS]: zeroVerdicts } });
  assert.match(noVerdict.comment, /^\*\*Not merged: review-failed — the review left no single verdict\.\*\*/);
  assert.doesNotMatch(noVerdict.comment, NO_COMMENT, "a comment with no verdict line is not a missing comment");
  const settings = { "repos/o/r/pulls/7/files?per_page=100": [{ filename: ".claude/settings.json" }] };
  const sensitiveClean = gate({ over: { ...settings, [COMMENTS]: realBody("fixdings[bot]") } });
  assert.equal(sensitiveClean.approved.length, 1, `the real clean body approves a sensitive change:\n${sensitiveClean.log}`);
  assert.match(sensitiveClean.comment, /^\*\*Not merged: needs-human — it changes sensitive paths\.\*\*\n\nThe review is clean, so the gate approved abc; a person merges it\./);
  for (const [what, files, head] of [
    ["sensitive", settings, /^\*\*Not merged: needs-human — it changes sensitive paths/],
    ["workflow", { "repos/o/r/pulls/7/files?per_page=100": [{ filename: WF }] }, /^\*\*Not merged: needs-human — this PR changes the review workflow/],
  ]) {
    const missing = gate({ over: { ...files, [COMMENTS]: realBody("claude[bot]") } });
    assert.match(missing.comment, head, missing.comment);
    assert.match(missing.comment, NO_COMMENT, `a ${what} stop with no tracking comment says so:\n${missing.comment}`);
    assert.doesNotMatch(missing.comment, NO_VERDICT, `a ${what} stop with no tracking comment does not blame the verdict`);
    assert.deepEqual(missing.approved, [], `a ${what} stop with no tracking comment approves nothing`);
    const counted = gate({ over: { ...files, [COMMENTS]: zeroVerdicts } });
    assert.match(counted.comment, NO_VERDICT, `a ${what} stop with a verdict-less comment keeps its wording:\n${counted.comment}`);
    assert.doesNotMatch(counted.comment, NO_COMMENT);
  }

  // The review workflow is judged from the PR's own file list, not by comparing blobs: a PR
  // merely BEHIND a default branch that updated it runs the default's copy (a pull_request run
  // uses the merge ref) and must still merge — and the gate reads no workflow blob at all.
  assert.ok(clean.merged && !/contents\//.test(clean.calls), "no blob comparison: a PR behind the base still merges");
  const files = (list) => ({ "repos/o/r/pulls/7/files?per_page=100": list,
    "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], changed_files: list.length } });
  for (const [what, list] of [
    ["edited", [{ filename: WF, status: "modified" }]],
    ["deleted", [{ filename: WF, status: "removed" }]],
    ["renamed away", [{ filename: "docs/old-review.yml", previous_filename: WF, status: "renamed" }]],
  ]) {
    const r = gate({ over: files(list), sensitive: "docs/" });
    assert.match(r.comment, /^\*\*Not merged: needs-human — this PR changes the review workflow/, `a ${what} review workflow`);
    assert.ok(!r.merged && r.labels, `a ${what} review workflow is never merged:\n${r.log}`);
    assert.equal(r.approved.length, 1, `a clean round of a ${what} review workflow is approved:\n${r.log}`);
    assert.match(r.comment, /the gate approved abc; a person reads the change and merges it/);
  }
  const wfFailed = gate({ conclusion: "failure", over: files([{ filename: WF, status: "modified" }]), sensitive: "docs/" });
  assert.deepEqual(wfFailed.approved, [], "a failed review of an edited review workflow approves nothing");
  assert.match(wfFailed.comment, /The review run failed, so the change is unreviewed and the gate approved nothing: re-run it first \(https:\/\/github\.com\/o\/r\/actions\/runs\/\d+\)/);
  // The repo variable's `@default` keeps the built-in list as the gate runs it.
  const added = gate({ over: files([{ filename: "apps/web/.devcontainer/Dockerfile", status: "modified" }]), sensitive: "@default docker/" });
  assert.match(added.comment, /^\*\*Not merged: needs-human — it changes sensitive paths/);
  assert.ok(!added.merged && added.comment.includes("apps/web/.devcontainer/Dockerfile"), `@default holds a nested devcontainer:\n${added.log}`);
  // Renaming a sensitive file away is a change to it.
  const away = gate({ over: files([{ filename: "docs/x.md", previous_filename: ".claude/rules/x.md", status: "renamed" }]) });
  assert.match(away.comment, /^\*\*Not merged: needs-human — it changes sensitive paths/);
  assert.ok(away.comment.includes(".claude/rules/x.md"), "the comment names the old path");
  // A clean review of a sensitive change: approved at the reviewed commit, labelled, not merged.
  assert.ok(!away.merged && away.labels, `a sensitive change is not merged:\n${away.log}`);
  assert.equal(away.approved.length, 1, `the clean verdict approves it:\n${away.log}`);
  assert.match(away.approved[0], /^repos\/o\/r\/pulls\/7\/reviews event=APPROVE commit_id=abc /);
  assert.match(away.comment, /the gate approved abc; a person merges it/);
  const awayRefused = gate({ approveFail: true, over: files([{ filename: ".claude/rules/x.md", status: "modified" }]) });
  assert.ok(!awayRefused.merged && awayRefused.labels && awayRefused.status === 0, awayRefused.log);
  assert.match(awayRefused.comment, /could not approve abc: turn on "Allow GitHub Actions to create and approve pull requests"/);
  const awayFailed = gate({ conclusion: "failure", over: files([{ filename: ".claude/rules/x.md", status: "modified" }]) });
  assert.deepEqual(awayFailed.approved, [], "a failed review of a sensitive change approves nothing");
  assert.match(awayFailed.comment, /^\*\*Not merged: needs-human — it changes sensitive paths/);
  // ...and says so: without the line it reads like the approved case.
  assert.match(awayFailed.comment, /The review run failed, so the change is unreviewed and the gate approved nothing: re-run it first \(https:\/\/github\.com\/o\/r\/actions\/runs\/\d+\)/);
  const awayBlocked = gate({ conclusion: "failure", over: { ...blocking, ...files([{ filename: ".claude/rules/x.md", status: "modified" }]) } });
  assert.match(awayBlocked.comment, /The review is not clean, so the gate approved nothing\./);
  // pulls/files caps at 3000: a short list fails safe.
  const capped = gate({ over: { "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], changed_files: 3400 } } });
  assert.match(capped.comment, /^\*\*Not merged: needs-human — too many files to check/);
  assert.ok(!capped.merged);

  const evil = gate({ over: { "repos/o/r/pulls/7/files?per_page=100": [{ filename: EVIL }] } });
  assert.match(evil.comment, /^\*\*Not merged: needs-human — /);
  assert.ok(evil.comment.includes(EVIL), "the comment names the path");
  assert.ok(!evil.log.includes("pwned") && !evil.pwned, `no PR-controlled text in the log, none executed:\n${evil.log}`);

  const red = gate({ checks: "1", checksJson: [{ name: "review", bucket: "pass" }, { name: "lint", bucket: "fail" }] });
  assert.match(red.comment, /^\*\*Not merged: merge-refused — a check on the head is not green/, "a red check is a refused merge");
  assert.ok(red.comment.includes("lint (fail)"), `the comment names the red check:\n${red.comment}`);
  assert.ok(red.comment.includes("actions/runs/123"), "the comment links the gate run");
  assert.ok(!red.merged);

  // `--watch` exits 1 for a failed read as well as a red check: the `--json` read tells them apart.
  const unread = gate({ checks: "1", checksFail: "gh: Server Error (HTTP 502)" });
  assert.equal(unread.status, 0, unread.log);
  assert.match(unread.comment, /^\*\*Not merged: gate-error — .*`checks`.*\.\*\*\n/, "a failed checks read is a gate error, not a red check");
  assert.ok(unread.labels && !unread.merged);

  const skipped = gate({ checksJson: [{ name: "review", bucket: "pass" }, { name: "deploy", bucket: "skipping" }] });
  assert.ok(skipped.merged && !skipped.comment, `a skipped check is not a red one:\n${skipped.comment}`);

  // A gh that returned the plain codes on `--json` (1 red) must still read as a red check (#377).
  const plainRc = gate({ checks: "1", checksJsonRc: "1", checksJson: [{ name: "lint", bucket: "fail" }] });
  assert.match(plainRc.comment, /^\*\*Not merged: merge-refused — a check on the head is not green/, "the JSON decides, not the exit code");
  assert.ok(plainRc.labels && !plainRc.merged);
  const empty = gate({ checksJson: [] });
  assert.match(empty.comment, /^\*\*Not merged: merge-refused — no checks reported on the head/, "an empty list is no checks, not a pass");
  assert.ok(!empty.merged);
  // Malformed entries are a labelled stop, never a jq error that kills the job unseen.
  const odd = gate({ checksJson: ["x", { name: 7, bucket: "pass" }] });
  assert.equal(odd.status, 0, odd.log);
  assert.match(odd.comment, /^\*\*Not merged: merge-refused — a check on the head is still pending/);
  assert.ok(odd.labels && !odd.merged);

  // gh's own wording when the head has no checks at all (probed on gh 2.101).
  const none = gate({ checks: "1", checksFail: "no checks reported on the 'fix/x' branch" });
  assert.match(none.comment, /^\*\*Not merged: merge-refused — no checks reported on the head/, "no checks is not a failed read");
  assert.ok(none.labels && !none.merged);

  // The watch broke early (its own read failed) while CI still ran: nothing was decided.
  const early = gate({ checks: "1", checksJson: [{ name: "ci", bucket: "pending" }] });
  assert.match(early.comment, /^\*\*Not merged: gate-error — .*`checks`/, "a pending check after a broken watch is a gate error");
  assert.ok(early.comment.includes("ci (pending)") && !early.merged);

  // The watch finished green, then a check (re-)started before the `--json` read.
  const late = gate({ checks: "0", checksJson: [{ name: "review", bucket: "pass" }, { name: "ci", bucket: "pending" }] });
  assert.match(late.comment, /^\*\*Not merged: merge-refused — a check on the head is still pending/, "a check started after the wait is not green");
  assert.ok(!late.merged);
  const lateRed = gate({ checks: "0", checksJson: [{ name: "ci", bucket: "fail" }] });
  assert.match(lateRed.comment, /^\*\*Not merged: merge-refused — a check on the head is not green/, "a green watch does not excuse a red read");
  assert.ok(lateRed.labels && !lateRed.merged);

  // A check name cannot close the fence the comment puts it in.
  const fence = gate({ checks: "1", checksJson: [{ name: "x```\n**injected**\tz", bucket: "fail" }] });
  assert.equal((fence.comment.match(/```/g) || []).length, 2, `one fence, opened and closed once:\n${fence.comment}`);
  assert.match(fence.comment, /^\*\*Not merged: merge-refused — a check on the head is not green/);
  assert.ok(fence.comment.includes("x **injected** z (fail)") && fence.labels && !fence.merged, fence.comment);

  // #379: a gh returning plain codes on `--json` — 8 for pending, 1 with an empty list.
  const rc8 = gate({ checks: "0", checksJsonRc: "8", checksJson: [{ name: "ci", bucket: "pending" }] });
  assert.match(rc8.comment, /^\*\*Not merged: merge-refused — a check on the head is still pending/, "exit 8 with JSON is still the JSON's");
  const emptyRc = gate({ checks: "1", checksJsonRc: "1", checksJson: [] });
  assert.match(emptyRc.comment, /^\*\*Not merged: merge-refused — no checks reported on the head/);
  // `[]` followed by junk is no list at all: a failed read, not "no checks".
  const junk = gate({ checks: "1", checksJson: "[] trailing" });
  assert.match(junk.comment, /^\*\*Not merged: gate-error — .*`checks`/, `junk after []:\n${junk.comment}`);
  assert.ok(junk.labels && !junk.merged);
  // The failed read's own words reach the log the comment links, prefixed so no line is a workflow command.
  assert.ok(unread.log.includes("gh: gh: Server Error (HTTP 502)"), unread.log);
  const cmd = gate({ checks: "1", checksFail: "::error::spoofed" });
  assert.ok(cmd.log.includes("gh: ::error::spoofed") && !/^::error::spoofed/m.test(cmd.log), cmd.log);

  // `--watch` has no limit; the job's timeout-minutes would kill it with no label or comment.
  // 124 is what `timeout` exits with when the limit expires.
  const jobMinutes = Number(readWorkflow(MERGE_WORKFLOW).match(/timeout-minutes: (\d+)/)[1]);
  // Two capped calls, in order: the watch, then the `--json` read (#379) — together under the job's limit.
  const [watchCap, readCap] = clean.timeout.trim().split("\n");
  const watchMinutes = Number(watchCap?.match(/^(\d+)m$/)?.[1]);
  const readMinutes = Number(readCap?.match(/^(\d+)m$/)?.[1]);
  assert.ok(watchMinutes > 0 && readMinutes > 0 && watchMinutes + readMinutes < jobMinutes,
    `the checks wait and read (${clean.timeout.trim()}) must be capped below the job's ${jobMinutes} minutes, leaving room to stop`);
  const pending = gate({ checks: "124" });
  assert.equal(pending.status, 0, pending.log);
  assert.match(pending.comment, new RegExp(`^\\*\\*Not merged: merge-refused — checks are still pending after ${watchMinutes} min\\.\\*\\*`),
    "checks still pending at the cap are a labelled stop, not a silently killed job");
  assert.ok(pending.labels && !pending.merged);

  const contributor = { "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], author_association: "CONTRIBUTOR",
    head: { sha: "abc", ref: "feature/x" }, user: { login: "jane-doe" } } };
  const perm = "repos/o/r/collaborators/jane-doe/permission";
  const outsider = gate({ over: contributor });
  assert.match(outsider.comment, /^\*\*Not merged: needs-human — /);
  assert.ok(!outsider.merged);
  assert.match(outsider.log, /Outsider: author_association=CONTRIBUTOR, permission=none, login=jane-doe\./,
    "a 404 is no access, and the stop logs what it read");
  const readOnly = gate({ over: { ...contributor, [perm]: { permission: "read" } } });
  assert.ok(!readOnly.merged && /permission=read/.test(readOnly.log), "read access is still an outsider");
  // A private org member: the association hides them, the permission does not.
  const privateMember = gate({ over: { ...contributor, [perm]: { permission: "admin" } } });
  assert.ok(privateMember.merged && !privateMember.labels, `write or admin access merges:\n${privateMember.log}`);
  const unreadPerm = gate({ over: contributor, fail: [perm] });
  assert.match(unreadPerm.comment, /^\*\*Not merged: gate-error — the gate could not read `author-permission`/, "a failed read is not a 404");
  assert.ok(!unreadPerm.merged);
  assert.doesNotMatch(clean.calls, /collaborators/, "a trusted association reads no permission");
  // The login and head ref come from the same PR read as the association, as its last columns.
  const claudePr = { "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], author_association: "NONE",
    head: { sha: "abc", ref: "claude/issue-7-1" }, user: { login: "fixdings[bot]" } } };
  const trusted = gate({ over: claudePr, repoPrivate: "true", headBranch: "claude/issue-7-1" });
  assert.ok(trusted.merged && !trusted.labels, `Claude's PR in a private repo merges:\n${trusted.log}`);
  // The gate files nothing, findings or not: followups.yml does, on the merge's `closed` event.
  const withLeftovers = { ...claudePr, [`repos/o/r/issues/7/comments?per_page=100&since=${STARTED}`]: [
    { id: 1, user: { login: "fixdings[bot]" }, created_at: "2026-10-06T10:00:05Z",
      body: "Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\nRound 1 of 5 · VERDICT: CLEAN\n\n" +
        "- [non-blocking] (50) a nit\n\nVERDICT: CLEAN" },
  ] };
  const leftovers = gate({ over: withLeftovers, repoPrivate: "true", headBranch: "claude/issue-7-1" });
  assert.ok(leftovers.merged && leftovers.issue === "" && !/issue create/.test(leftovers.calls), `the gate files no issue:\n${leftovers.log}`);
  // A public repo: Claude's PR is trusted through the issue its branch names, `claude/issue-7-…`.
  const sourceIssue = (user, author_association) => ({ ...claudePr, "repos/o/r/issues/7": { user: { login: user }, author_association } });
  const publicRepo = gate({ over: sourceIssue("jane-doe", "NONE"), repoPrivate: "false", headBranch: "claude/issue-7-1" });
  assert.ok(!publicRepo.merged, "an outsider's issue keeps the outsider stop");
  assert.match(publicRepo.comment, /^\*\*Not merged: needs-human — the author is not an owner/);
  assert.match(publicRepo.calls, /collaborators\/jane-doe\/permission/, "an untrusted association is read again as a permission");
  for (const [user, assoc] of [["owner", "OWNER"], ["member", "MEMBER"], ["helper", "COLLABORATOR"], ["fixdings[bot]", "NONE"]]) {
    const r = gate({ over: sourceIssue(user, assoc), repoPrivate: "false", headBranch: "claude/issue-7-1" });
    assert.ok(r.merged && !r.labels, `${user}'s issue makes Claude's PR trusted in a public repo:\n${r.log}`);
  }
  const privateMemberIssue = gate({ over: { ...sourceIssue("hidden", "CONTRIBUTOR"), "repos/o/r/collaborators/hidden/permission": { permission: "write" } },
    repoPrivate: "false", headBranch: "claude/issue-7-1" });
  assert.ok(privateMemberIssue.merged, `write access trusts a private member's issue:\n${privateMemberIssue.log}`);
  const unreadIssue = gate({ over: claudePr, fail: ["repos/o/r/issues/7"], repoPrivate: "false", headBranch: "claude/issue-7-1" });
  assert.match(unreadIssue.comment, /^\*\*Not merged: gate-error — the gate could not read `source-issue`/, "a failed issue read is a gate error");
  const otherBranch = { ...sourceIssue("owner", "OWNER"), "repos/o/r/pulls/7": { ...claudePr["repos/o/r/pulls/7"], head: { sha: "abc", ref: "claude/pr-7-1" } } };
  const notFromIssue = gate({ over: otherBranch, repoPrivate: "false", headBranch: "claude/pr-7-1" });
  assert.ok(!notFromIssue.merged && !/repos\/o\/r\/issues\/7 /.test(notFromIssue.calls), "a branch naming no issue reads none and stops");
  // The other trusted bots merge in a private repo.
  const botPr = (login) => ({ ...withLeftovers, "repos/o/r/pulls/7": { ...base["repos/o/r/pulls/7"], author_association: "NONE",
    head: { sha: "abc", ref: "feature/x" }, user: { login } } });
  for (const [login, gateBot] of [["dependabot[bot]", ""], ["github-actions[bot]", ""], ["fixdings-approval[bot]", "fixdings-approval[bot]"], ["fixdings-releaser[bot]", ""], ["fixdings[bot]", ""]]) {
    const r = gate({ over: botPr(login), repoPrivate: "true", headBranch: "feature/x", gateBot });
    assert.ok(r.merged && !r.labels, `${login}'s PR in a private repo merges:\n${r.log}`);
  }
  const renovate = gate({ over: botPr("renovate[bot]"), repoPrivate: "true", headBranch: "feature/x" });
  assert.ok(!renovate.merged, "an unlisted bot is an outsider");
  assert.match(renovate.log, /Outsider: author_association=NONE, permission=none, login=renovate\[bot\]\./);
});

// followups.yml: once a PR merges, its last review's open findings become one issue.
test("the follow-ups workflow runs only on a merge and files the last review's findings once", () => {
  const wf = readWorkflow(".github/workflows/followups.yml");
  assert.match(wf, /^ {4}if: github\.event\.pull_request\.merged == true$/m, "a PR closed unmerged files nothing");
  assert.doesNotMatch(wf, /ref: \$\{\{ github\.event\.pull_request/, "the job checks out no PR code");

  const STARTED = "2026-10-06T10:00:00Z";
  const key = (url) => url.replace(/[^A-Za-z0-9]/g, "_");
  // No `status=` in the query: with `branch=` it hid a finished run (PR #47). The fake answers only
  // this exact URL, so putting it back fails here.
  const RUNS = "repos/o/r/actions/workflows/claude-code-review.yml/runs?event=pull_request&branch=feat%26x&per_page=100";
  const COMMENTS = `repos/o/r/issues/7/comments?per_page=100&since=${STARTED}`;
  const review = (findings) => ({ id: 1, user: { login: "fixdings[bot]" }, created_at: "2026-10-06T10:00:05Z",
    html_url: "https://github.com/o/r/pull/7#issuecomment-1",
    body: `Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\nRound 2 of 3 · VERDICT: BLOCKING 1\n\n${findings}\n\nVERDICT: BLOCKING 1` });
  const COMMITS = "repos/o/r/pulls/7/commits?per_page=100";
  // As GitHub returns them once the PR is closed: no run names its PR. Run 100 is a later PR's,
  // from the same branch name; only the commits tell them apart.
  const base = {
    [COMMITS]: [{ sha: "a1" }, { sha: "b2" }],
    [RUNS]: { workflow_runs: [
      // Run 99 is red because its verdict is BLOCKING (review.yml's last step); run 101 was cancelled.
      { id: 98, conclusion: "success", head_sha: "a1", run_started_at: "2026-10-05T10:00:00Z", html_url: "https://github.com/o/r/actions/runs/98", pull_requests: [] },
      { id: 99, conclusion: "failure", head_sha: "b2", run_started_at: STARTED, html_url: "https://github.com/o/r/actions/runs/99", pull_requests: [] },
      { id: 100, conclusion: "success", head_sha: "c3", run_started_at: "2026-10-07T10:00:00Z", html_url: "https://github.com/o/r/actions/runs/100", pull_requests: [] },
      { id: 101, conclusion: "cancelled", head_sha: "b2", run_started_at: "2026-10-06T11:00:00Z", html_url: "https://github.com/o/r/actions/runs/101", pull_requests: [] },
      // The query no longer filters by status, so a run still going comes back too, with no
      // conclusion: never the last review (its comment's URL is not in the fake, so reading it fails).
      { id: 102, status: "in_progress", conclusion: null, head_sha: "b2", run_started_at: "2026-10-08T10:00:00Z", html_url: "https://github.com/o/r/actions/runs/102", pull_requests: [] },
    ] },
    [COMMENTS]: [review("- [blocking] (80) **Race** `a.js:3`\n  its scenario, see #12 and @owner\n- [non-blocking] (50) a nit")],
  };
  const fakeGh = [
    "#!/bin/sh",
    'echo "$*" >> "$FAKE_DIR/calls"',
    'case "$1" in',
    "  api)",
    '    shift; jq=""; url=""; paged=""; method=""; fields=""',
    '    while [ $# -gt 0 ]; do case "$1" in --paginate) paged=1 ;; --jq) jq=$2; shift ;; -X) method=$2; shift ;; -F) fields="$fields $2"; shift ;; *) url=$1 ;; esac; shift; done',
    // Step 5's milestone: recorded, or refused when FAKE_PATCH_FAIL is set.
    '    if [ "$method" = PATCH ]; then [ -n "$FAKE_PATCH_FAIL" ] && { echo "gh: HTTP 422" >&2; exit 1; }; echo "$url$fields" >> "$FAKE_DIR/patched"; exit 0; fi',
    // Step 0's label removal: done, or refused with FAKE_UNLABEL_FAIL's message.
    '    if [ "$method" = DELETE ]; then [ -n "$FAKE_UNLABEL_FAIL" ] && { echo "$FAKE_UNLABEL_FAIL" >&2; exit 1; }; exit 0; fi',
    "    f=\"$FAKE_DIR/api/$(printf '%s' \"$url\" | tr -c 'A-Za-z0-9' '_')\"",
    '    [ -f "$f" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }',
    '    if [ -n "$jq" ]; then exec jq -r "$jq" "$f"; else cat "$f"; fi ;;',
    "  issue)",
    '    case "$2" in',
    '      list) printf "%s" "$FAKE_ISSUES" ;;',
    '      create) [ -n "$FAKE_ISSUE_FAIL" ] && { echo "gh: HTTP 403" >&2; exit 1; }; while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/issue"; shift; done; echo "https://github.com/o/r/issues/900" ;;',
    "    esac ;;",
    "  pr) ;;",
    "esac",
  ].join("\n");
  const run = ({ over = {}, issues = [], issueFail = false, milestone = "", patchFail = false, labels = [], unlabelFail = "" } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "followups-"));
    try {
      writeFileSync(join(dir, "gh"), fakeGh);
      chmodSync(join(dir, "gh"), 0o755);
      mkdirSync(join(dir, "api"));
      for (const [url, v] of Object.entries({ ...base, ...over })) {
        if (v !== undefined) writeFileSync(join(dir, "api", key(url)), JSON.stringify(v));
      }
      const r = spawnSync("bash", ["--noprofile", "--norc"], {
        input: actionScript("followups"), encoding: "utf8", cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GITHUB_ACTION_PATH: actionPath("followups"), TMPDIR: dir,
          GH_TOKEN: "x", GH_REPO: "o/r", PR: "7", HEAD_BRANCH: "feat&x",
          FAKE_ISSUES: JSON.stringify(issues), FAKE_ISSUE_FAIL: issueFail ? "1" : "", MILESTONE: milestone, FAKE_PATCH_FAIL: patchFail ? "1" : "",
          LABELS: JSON.stringify(labels), FAKE_UNLABEL_FAIL: unlabelFail },
      });
      const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
      return { status: r.status, log: r.stdout + r.stderr, calls: read("calls"), issue: read("issue"), patched: read("patched") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const filed = run();
  assert.equal(filed.status, 0, filed.log);
  assert.match(filed.calls, /issue create --title Review follow-ups from #7 --body-file/, filed.calls);
  assert.match(filed.issue, /^Review findings still open when #7 merged\. From the final review: https:\/\/github\.com\/o\/r\/pull\/7#issuecomment-1\n\n/,
    "the newest review run of THIS PR, linked by its comment");
  assert.match(filed.issue, /\n- \[ \] \[blocking\] \(80\) \*\*Race\*\* `a\.js:3`\n {2}its scenario, see #​12 and @​owner\n- \[ \] \[non-blocking\] \(50\) a nit\n$/,
    "every open finding, blocking too; no mention or cross-reference survives");
  assert.match(filed.calls, /pr comment 7 --body Follow-ups filed: https:\/\/github\.com\/o\/r\/issues\/900/, "linked on the PR");
  assert.equal(filed.patched, "", "a PR with no milestone sets none");

  // The PR's milestone goes on the issue, by number; a refusal leaves the issue filed and linked.
  const onMilestone = run({ milestone: "4" });
  assert.equal(onMilestone.status, 0, onMilestone.log);
  assert.equal(onMilestone.patched, "repos/o/r/issues/900 milestone=4\n", "the issue joins the PR's milestone");
  const offMilestone = run({ milestone: "4", patchFail: true });
  assert.equal(offMilestone.status, 0, offMilestone.log);
  assert.match(offMilestone.log, /::warning::Could not put https:\/\/github\.com\/o\/r\/issues\/900 on PR #7's milestone\./);
  assert.match(offMilestone.calls, /pr comment 7 --body Follow-ups filed:/, "still linked on the PR");

  // A re-run finds the issue by its exact title; `#70`'s issue is not this PR's.
  const other = run({ issues: [{ title: "Review follow-ups from #70", url: "https://github.com/o/r/issues/5" }] });
  assert.match(other.calls, /issue create/, "#70's issue does not stop #7's");
  const again = run({ issues: [{ title: "Review follow-ups from #7", url: "https://github.com/o/r/issues/900" }] });
  assert.ok(again.status === 0 && !/issue create|pr comment/.test(again.calls), `filed once:\n${again.log}`);

  const unreviewed = run({ over: { [RUNS]: { workflow_runs: [] } } });
  assert.ok(unreviewed.status === 0 && !/issue create/.test(unreviewed.calls), `no review, nothing filed:\n${unreviewed.log}`);
  assert.match(unreviewed.log, /No review ran on PR #7/);
  // A newer failed run that never wrote a verdict did not finish: the round before it stands.
  const EARLIER = "repos/o/r/issues/7/comments?per_page=100&since=2026-10-05T10:00:00Z";
  const crashed = run({ over: {
    [COMMENTS]: [{ ...review(""), body: "Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\nRound 3 of 3 · Reviewing…" }],
    [EARLIER]: [{ ...review("- [blocking] (75) Older"), html_url: "https://github.com/o/r/pull/7#issuecomment-0",
      body: review("- [blocking] (75) Older").body.replace("runs/99", "runs/98") }] } });
  assert.equal(crashed.status, 0, crashed.log);
  assert.match(crashed.issue, /From the final review: https:\/\/github\.com\/o\/r\/pull\/7#issuecomment-0\n\n- \[ \] \[blocking\] \(75\) Older\n$/,
    `the last finished round is filed:\n${crashed.log}`);
  const neverFinished = run({ over: { [RUNS]: { workflow_runs: [base[RUNS].workflow_runs[1]] },
    [COMMENTS]: [{ ...review(""), body: "Claude finished [View job](https://github.com/o/r/actions/runs/99)" }] } });
  assert.ok(neverFinished.status === 0 && !/issue create/.test(neverFinished.calls), neverFinished.log);
  assert.match(neverFinished.log, /No review of PR #7 finished/);
  const clean = run({ over: { [COMMENTS]: [review("No findings.")] } });
  assert.ok(clean.status === 0 && !/issue create/.test(clean.calls), `no open finding, nothing filed:\n${clean.log}`);

  // A failure fails the job, so it shows and can be re-run; nothing is linked.
  const refused = run({ issueFail: true });
  assert.notEqual(refused.status, 0, refused.log);
  assert.doesNotMatch(refused.calls, /pr comment/);

  // A merged PR loses the `needs-human` a stop left, whatever else the run does; one without it
  // costs no call.
  const UNLABEL = /^api -X DELETE repos\/o\/r\/issues\/7\/labels\/needs-human$/m;
  assert.doesNotMatch(filed.calls, UNLABEL, "no label, no call");
  for (const [what, r] of [
    ["filed", run({ labels: ["bug", "needs-human"] })],
    ["already filed", run({ labels: ["needs-human"], issues: [{ title: "Review follow-ups from #7", url: "https://github.com/o/r/issues/900" }] })],
    ["unreviewed", run({ labels: ["needs-human"], over: { [RUNS]: { workflow_runs: [] } } })],
  ]) {
    assert.equal(r.status, 0, r.log);
    assert.match(r.calls, UNLABEL, `${what}: takes needs-human off`);
  }
  assert.doesNotMatch(run({ labels: ["needs-humans"] }).calls, UNLABEL, "only the exact label");
  // Gone since the event (a 404): no warning, and the run goes on. Any other refusal is a warning.
  const gone = run({ labels: ["needs-human"], unlabelFail: "gh: Label does not exist (HTTP 404)" });
  assert.equal(gone.status, 0, gone.log);
  assert.match(gone.log, /PR #7 no longer carries needs-human\./);
  assert.doesNotMatch(gone.log, /::warning::/);
  assert.match(gone.calls, /issue create/, "still files");
  const denied = run({ labels: ["needs-human"], unlabelFail: "gh: Resource not accessible by integration (HTTP 403)" });
  assert.equal(denied.status, 0, denied.log);
  assert.match(denied.log, /::warning::Could not remove needs-human from PR #7: gh: Resource not accessible by integration \(HTTP 403\)/);
  assert.match(denied.calls, /issue create/, "still files");
});

// dependabot-failures.yml: a failed run on an open Dependabot PR becomes one issue, which the
// PR's body closes.
test("the Dependabot failures workflow files one issue per PR and links it from the PR's body", () => {
  const wf = readWorkflow(".github/workflows/dependabot-failures.yml");
  const gate = collapsed(wf.match(/^ {4}if: >-\n((?: {6}.*\n)+)/m)?.[1] ?? "");
  assert.doesNotMatch(gate, /actor/, "whoever started the run: updating the PR from its base starts it as a person");
  assert.match(gate, /conclusion == 'failure' \|\| github\.event\.workflow_run\.conclusion == 'timed_out'/, "a failed run only");
  assert.match(gate, /!startsWith\(github\.event\.workflow_run\.path, '\.github\/workflows\/claude'\)/, "a Claude caller's run is no CI failure");
  assert.doesNotMatch(wf, /ref: \$\{\{ github\.event\.workflow_run/, "the job checks out no PR code");

  const JOBS = "repos/o/r/actions/runs/55/attempts/2/jobs?per_page=100";
  const MARKER = "<!-- dependabot-failure run=55 attempt=2 -->";
  const fakeGh = [
    "#!/bin/sh",
    'echo "$*" >> "$FAKE_DIR/calls"',
    // Every --body-file lands in $FAKE_DIR/<subcommand>.
    'save() { k=$1; while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/$k"; shift; done; }',
    'case "$1 $2" in',
    // The REST lists: the open issues (no search, whose index lags), or the attempt's jobs.
    '  "api repos/o/r/issues?state=open&per_page=100") printf "%s" "$FAKE_ISSUES" | jq -r "$(printf "%s" "$*" | sed -n "s/.*--jq //p")" ;;',
    '  "api "*) printf "%s" "$FAKE_JOBS" | jq -r "$(printf "%s" "$*" | sed -n "s/.*--jq //p")" ;;',
    '  "pr list") printf "%s" "$FAKE_PR" | jq -c "$(printf "%s" "$*" | sed -n "s/.*--jq //p")" ;;',
    '  "pr edit") save edit "$@" ;;',
    '  "issue view") printf "%s\\n" "$FAKE_SEEN" ;;',
    '  "issue comment") save comment "$@" ;;',
    '  "issue create") save create "$@"; echo "https://github.com/o/r/issues/900" ;;',
    "esac",
  ].join("\n");
  const PR = { number: 7, headRefOid: "abc", body: "Bumps x from 1 to 2.", isCrossRepository: false, author: { login: "app/dependabot", is_bot: true } };
  const JOB_LIST = { jobs: [
    { name: "test", html_url: "https://github.com/o/r/actions/runs/55/job/1", conclusion: "failure" },
    { name: "lint", html_url: "https://github.com/o/r/actions/runs/55/job/2", conclusion: "success" },
  ] };
  const run = ({ prs = [PR], issues = [], seen = "", jobs = JOB_LIST } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "dependabot-"));
    try {
      writeFileSync(join(dir, "gh"), fakeGh);
      chmodSync(join(dir, "gh"), 0o755);
      const r = spawnSync("bash", ["--noprofile", "--norc"], {
        input: actionScript("dependabot-failure"), encoding: "utf8", cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, TMPDIR: dir, GITHUB_ACTION_PATH: actionPath("dependabot-failure"),
          GH_TOKEN: "x", GH_REPO: "o/r", HEAD_BRANCH: "dependabot/npm_and_yarn/x-2", HEAD_SHA: "abc",
          RUN_ID: "55", RUN_ATTEMPT: "2", RUN_URL: "https://github.com/o/r/actions/runs/55", WORKFLOW_NAME: "CI",
          FAKE_PR: JSON.stringify(prs), FAKE_ISSUES: JSON.stringify(issues), FAKE_SEEN: seen, FAKE_JOBS: JSON.stringify(jobs) },
      });
      const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
      return { status: r.status, log: r.stdout + r.stderr, calls: read("calls"),
        create: read("create"), comment: read("comment"), edit: read("edit") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // First failure: the issue, with the failed jobs only, and the PR's body closes it.
  const filed = run();
  assert.equal(filed.status, 0, filed.log);
  assert.match(filed.calls, /^pr list --head dependabot\/npm_and_yarn\/x-2 --state open /m, "the branch's open PR");
  assert.match(filed.calls, /issue create --title Dependabot PR #7 failed CI --body-file/, filed.calls);
  assert.ok(filed.calls.includes(`api ${JOBS} --paginate`), "the failed attempt's jobs");
  assert.equal(filed.create, `${MARKER}\n\n**CI** failed on #7 at abc: https://github.com/o/r/actions/runs/55\n\n- [test](https://github.com/o/r/actions/runs/55/job/1): failure\n`);
  assert.equal(filed.edit, "Bumps x from 1 to 2.\n\nCloses #900\n", "the merge closes the issue");

  // A run with no job listed still files, with the run link alone.
  const noJobs = run({ jobs: { jobs: [] } });
  assert.equal(noJobs.create, `${MARKER}\n\n**CI** failed on #7 at abc: https://github.com/o/r/actions/runs/55\n`, noJobs.log);

  // A later failure comments on the open issue; a body that closes it already is left alone.
  const linked = { ...PR, body: "Bumps x.\n\ncloses #12\r\nCloses #12" };
  // The list holds PRs too: one titled like the issue is not it.
  const later = run({ prs: [linked], issues: [{ number: 70, title: "Dependabot PR #70 failed CI" },
    { number: 11, title: "Dependabot PR #7 failed CI", pull_request: { url: "x" } }, { number: 12, title: "Dependabot PR #7 failed CI" }] });
  assert.equal(later.status, 0, later.log);
  assert.doesNotMatch(later.calls, /issue create/, "#7's issue, not #70's, found by exact title");
  assert.doesNotMatch(later.calls, /--search|issue list/, "the search index lags a new issue: the second failure of a push would file twice");
  assert.match(later.calls, /^issue comment 12 --body-file/m);
  assert.ok(later.comment.startsWith(MARKER), later.comment);
  assert.doesNotMatch(later.calls, /pr edit/, "the body links the issue already");
  // `#120` is not `#12`: the line goes back in.
  const relinked = run({ prs: [{ ...PR, body: "Closes #120" }], issues: [{ number: 12, title: "Dependabot PR #7 failed CI" }] });
  assert.equal(relinked.edit, "Closes #120\n\nCloses #12\n", relinked.log);

  // A re-run of the same attempt adds nothing to the issue.
  const again = run({ prs: [linked], issues: [{ number: 12, title: "Dependabot PR #7 failed CI" }], seen: `old\n${MARKER}` });
  assert.equal(again.status, 0, again.log);
  assert.doesNotMatch(again.calls, /issue (create|comment)|pr edit/, again.calls);

  // A fork's PR from a branch of the same name, at the same commit, is not Dependabot's.
  const forked = run({ prs: [{ ...PR, number: 8, isCrossRepository: true }, PR] });
  assert.match(forked.calls, /issue create --title Dependabot PR #7 failed CI/, forked.log);

  // A PR someone else opened from a `dependabot/` branch is not Dependabot's: the next one is.
  const other = { ...PR, number: 9, author: { login: "octocat", is_bot: false } };
  const byAuthor = run({ prs: [other, PR] });
  assert.match(byAuthor.calls, /^pr list .*--json [^ ]*author/m, "the author is read");
  assert.match(byAuthor.calls, /issue create --title Dependabot PR #7 failed CI/, byAuthor.log);

  // No open PR, a fork's PR only, a PR someone else opened, or a PR that moved on: nothing.
  for (const prs of [[], [{ ...PR, isCrossRepository: true }], [other], [{ ...PR, headRefOid: "def" }]]) {
    const none = run({ prs });
    assert.equal(none.status, 0, none.log);
    assert.doesNotMatch(none.calls, /issue|pr edit/, none.calls);
  }
});

// The review fixer: agent mode on `workflow_run`, so it is not in WORKFLOWS (track_progress is
// tag-mode only and the action refuses it on this event). It must act on Claude's own PRs and
// nothing else, and hand the PR to a person once the review budget is spent.
const FIX_WORKFLOW = ".github/workflows/review-fix.yml";
// In step order: the round step and the hand-off to a person are actions; the PR-body refresh is
// the workflow's one run block.
const fixBlocks = () => {
  const blocks = runBlocks(readWorkflow(FIX_WORKFLOW));
  assert.equal(blocks.length, 1, "the fix workflow has one run block, the PR-body refresh");
  return [actionScript("review-fix-round"), blocks[0], actionScript("review-fix-handoff")];
};
const fixScript = () => fixBlocks()[0];

// A fix can make the PR body untrue (#471's walk). Claude writes the new body to a file; the step
// applies it with github.token, so Claude's own allowlist never holds `gh pr edit`.
test("the fix workflow refreshes the PR body from Claude's file, and only from it", () => {
  const run = (content) => {
    const dir = mkdtempSync(join(tmpdir(), "body-"));
    try {
      writeFileSync(join(dir, "gh"), '#!/bin/sh\necho "$*" >> "$FAKE_DIR/calls"\nwhile [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/applied"; shift; done\n');
      chmodSync(join(dir, "gh"), 0o755);
      if (content !== undefined) writeFileSync(join(dir, "claude-review-fix-body.md"), content);
      const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail"], {
        input: fixBlocks()[1], encoding: "utf8", cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, PR: "7", GH_REPO: "o/r", BODY_FILE: "claude-review-fix-body.md" },
      });
      const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
      return { status: r.status, log: r.stdout + r.stderr, calls: read("calls"), applied: read("applied") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const none = run(undefined);
  assert.ok(none.status === 0 && !none.calls, `no body file, no edit:\n${none.log}`);
  const given = run("Reverts the sentence.\n\nRefs #483\n");
  assert.equal(given.status, 0, given.log);
  assert.match(given.calls, /^pr edit 7 --body-file /, "the body is applied to this PR");
  assert.equal(given.applied, "Reverts the sentence.\n\nRefs #483\n", "verbatim, through a file");

  const src = readWorkflow(FIX_WORKFLOW);
  const steps = stepBlocks(src);
  const at = (re) => {
    const i = steps.findIndex((s) => re.test(s));
    assert.notEqual(i, -1, `no step matches ${re} — its spelling changed`);
    return i;
  };
  assert.ok(at(/name: Refresh the PR body/) < at(/name: Hand the PR to a person/), "the body is fixed before any hand-off comment");
  assert.ok(!allowedTools(src).some((r) => /^Bash\(gh pr edit\b/.test(r)), "Claude itself never holds gh pr edit");
});

// A workflow edited on a PR branch runs with the repo's secrets on the next push, so only the run
// a person starts (claude.yml) may write one; the unattended fixer hands the diff back instead.
test("only claude.yml asks for workflows: write; the fixer hands a workflow change to a person", () => {
  assert.equal(mintPermissions(readWorkflow(TAG_WORKFLOW)).workflows, "write", `${TAG_WORKFLOW}: no workflows: write`);
  const fix = readWorkflow(FIX_WORKFLOW);
  assert.equal(mintPermissions(fix).workflows, undefined, "the unattended fixer must not write workflows");
  assert.doesNotMatch(fix, /workflows: write/, "the unattended fixer must not write workflows");

  const handoff = fixBlocks()[2];
  // `head` is the PR head the step re-reads after Claude ran; "abc" is the reviewed one.
  const run = (content, head = "def") => {
    const dir = mkdtempSync(join(tmpdir(), "handoff-"));
    try {
      writeFileSync(join(dir, "gh"), '#!/bin/sh\ncase "$1" in api) [ "$FAKE_HEAD" = fail ] && exit 1; echo "$FAKE_HEAD"; exit 0 ;; esac\ncase "$2" in\n  comment) while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/comment"; shift; done ;;\n  edit) echo labelled >> "$FAKE_DIR/labels" ;;\nesac\n');
      chmodSync(join(dir, "gh"), 0o755);
      if (content !== undefined) writeFileSync(join(dir, "claude-review-fix-handoff.md"), content);
      const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail"], {
        input: handoff, encoding: "utf8", cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GITHUB_ACTION_PATH: actionPath("review-fix-handoff"), TMPDIR: dir, PR: "7", HANDOFF: "claude-review-fix-handoff.md",
          GH_REPO: "o/r", HEAD_SHA: "abc", ROUND: "2", FAKE_HEAD: head, GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "5" },
      });
      const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
      return { status: r.status, log: r.stdout + r.stderr, comment: read("comment"), labels: read("labels") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const pushed = run(undefined);
  assert.ok(pushed.status === 0 && !pushed.comment && !pushed.labels, `a fix was pushed, nothing posted:\n${pushed.log}`);
  // No push → no next review → the budget branch never runs, so the stall is handed off here.
  for (const head of ["abc", "fail"]) {
    const stalled = run(undefined, head);
    assert.equal(stalled.status, 0, stalled.log);
    assert.match(stalled.comment, /^\*\*Not fixed: needs-human — the fixer committed nothing for review round 2/, `head ${head}`);
    assert.ok(stalled.labels, `head ${head}: a stalled PR is labelled needs-human`);
  }
  const given = run("```diff\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n```\n");
  assert.equal(given.status, 0, given.log);
  assert.match(given.comment, /^\*\*Not fixed: needs-human — /);
  assert.match(given.comment, /\.github\/workflows\/ci\.yml/, "the diff is in the comment");
  assert.ok(given.labels, "and the PR is labelled needs-human");
});

// The caller's `on: workflow_run` by name and its `cancel-in-progress: false` are pinned in callers.test.mjs.
test("the fix workflow runs only for claude/ branches, checking out after the author check", () => {
  const src = readWorkflow(FIX_WORKFLOW);
  assert.match(src, /workflow_run\.path == '\.github\/workflows\/claude-code-review\.yml'/, "the review's path is pinned");
  assert.match(src, /startsWith\(github\.event\.workflow_run\.head_branch, 'claude\/'\)/, "claude/ branches only");
  assert.match(src, /\(github\.event\.workflow_run\.conclusion == 'success' \|\| github\.event\.workflow_run\.conclusion == 'failure'\)/,
    "a BLOCKING round fails its review run, so the fixer must admit a failed run");
  const steps = stepBlocks(src);
  const at = (re) => {
    const i = steps.findIndex((s) => re.test(s));
    assert.notEqual(i, -1, `no step matches ${re} — its spelling changed`);
    return i;
  };
  // The PR checkout, told apart from the checkout of this repo's actions by its ref.
  const prCheckout = /uses: actions\/checkout@[^\n]*\n\s*with:\n\s*ref: \$\{\{ github\.event\.workflow_run\.head_sha \}\}/;
  assert.ok(at(/id: round/) < at(prCheckout), "the PR head is checked out only after the round step vets it");
  for (const s of steps.filter((s) => prCheckout.test(s) || /claude-code-action/.test(s))) {
    assert.match(s, /if: steps\.round\.outputs\.fix == 'yes'/, "checkout and Claude run only when the round step says fix");
  }
  assert.match(src, /CLAUDE_BRANCH: \$\{\{ github\.event\.workflow_run\.head_branch \}\}/, "commits land on the PR's branch");
  assert.match(src, /use_commit_signing: true/, "commits go through the file_ops tool, as the App");
  assert.doesNotMatch(src, /\$\{\{[^}]*\bbody\b[^}]*\}\}/, "the review body never reaches the prompt through an expression");
});

test("the fix workflow's allowlist reaches this PR only", () => {
  const rules = allowedTools(readWorkflow(FIX_WORKFLOW));
  assert.ok(rules.includes("mcp__github_file_ops__commit_files"), "agent mode adds no commit tool by itself");
  for (const rule of rules.filter((r) => r.includes("*"))) {
    assert.ok(!grantsUnreviewedProgram(rule) && !wildcardBeforeSubcommand(rule), `${rule} is not a bounded grant`);
  }
  for (const banned of [/^Bash\(gh api\b/, /^Bash\(gh pr (create|edit|merge)\b/, /^Bash\(git (push|commit)\b/]) {
    assert.ok(!rules.some((r) => banned.test(r)), `the fixer must not hold ${banned}`);
  }
});

test("the fix workflow's round step end to end against a fake gh", () => {
  const script = fixScript();
  const STARTED = "2026-10-12T10:00:00Z";
  const fakeGh = [
    "#!/bin/sh",
    'case "$1" in',
    "  api)",
    '    shift; jq=""; url=""',
    '    while [ $# -gt 0 ]; do case "$1" in --paginate) ;; --jq) jq=$2; shift ;; *) url=$1 ;; esac; shift; done',
    // Keyed by the exact URL, as the gate's fake is: a wrong endpoint or a dropped `since=` 404s.
    `    case "$url" in "repos/o/r/issues/7/comments?per_page=100&since=${STARTED}") f="$FAKE_DIR/comments" ;; "repos/o/r/pulls/7") f="$FAKE_DIR/pr" ;; *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;; esac`,
    '    if [ -n "$jq" ]; then exec jq -r "$jq" "$f"; else cat "$f"; fi ;;',
    "  pr)",
    '    case "$2" in',
    '      comment) while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$FAKE_DIR/comment"; shift; done ;;',
    '      edit) echo labelled >> "$FAKE_DIR/labels" ;;',
    "    esac ;;",
    "esac",
  ].join("\n");
  const run = ({ author = "fixdings[bot]", state = "open", head = "abc", status }) => {
    const dir = mkdtempSync(join(tmpdir(), "fix-"));
    try {
      writeFileSync(join(dir, "gh"), fakeGh);
      chmodSync(join(dir, "gh"), 0o755);
      writeFileSync(join(dir, "pr"), JSON.stringify({ state, head: { sha: head }, user: { login: author } }));
      const body = `Claude finished [View job](https://github.com/o/r/actions/runs/99)\n\n${status}\n\n` +
        "```\nRound 1 of 3 · VERDICT: CLEAN\n```\n\n- [x] review\n\nVERDICT: x";
      writeFileSync(join(dir, "comments"), JSON.stringify([
        { id: 1, user: { login: "fixdings[bot]" }, created_at: "2026-10-12T10:00:05Z", html_url: "https://x/c1", body },
      ]));
      const out = join(dir, "out");
      writeFileSync(out, "");
      const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail"], {
        input: script, encoding: "utf8", cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, GITHUB_ACTION_PATH: actionPath("review-fix-round"), TMPDIR: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: out,
          GH_TOKEN: "x", GH_REPO: "o/r", PR: "7", HEAD_SHA: "abc", RUN_ID: "99", RUN_STARTED_AT: STARTED },
      });
      const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
      return { status: r.status, log: r.stdout + r.stderr, output: read("out"), comment: read("comment"),
        labels: read("labels"), review: read("review-round.md") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const fix = run({ status: "Round 2 of 3 · VERDICT: BLOCKING 2" });
  assert.equal(fix.status, 0, fix.log);
  assert.equal(fix.output, "fix=yes\nn=2\nbudget=3\nblocking=2\n", `a blocking round under budget is fixed:\n${fix.log}`);
  assert.match(fix.review, /BLOCKING 2/, "the review body is handed to Claude as a file");
  assert.ok(!fix.comment && !fix.labels, "a fix round posts nothing itself");

  const human = run({ author: "someone", status: "Round 1 of 3 · VERDICT: BLOCKING 1" });
  assert.ok(human.status === 0 && !human.output && !human.comment, `a person's PR is never touched:\n${human.log}`);
  const stale = run({ head: "def", status: "Round 1 of 3 · VERDICT: BLOCKING 1" });
  assert.ok(stale.status === 0 && !stale.output, "a moved head waits for its own review");
  const clean = run({ status: "Round 2 of 3 · VERDICT: CLEAN" });
  assert.ok(clean.status === 0 && !clean.output && !clean.comment, "a clean round needs no fix");

  const spent = run({ status: "Round 3 of 3 · VERDICT: BLOCKING 1" });
  assert.equal(spent.status, 0, spent.log);
  assert.ok(!spent.output && spent.labels, "at the budget the PR is labelled, not fixed");
  assert.match(spent.comment, /^\*\*Not fixed: budget spent — round 3 of 3 still has 1 blocking finding\(s\)\.\*\*/);
  assert.match(spent.comment, /https:\/\/x\/c1/, "the comment links the last review");
  // A person pushed past the budget and the next round still blocks: still stopped, never fixed.
  const past = run({ status: "Round 4 of 3 · VERDICT: BLOCKING 2" });
  assert.ok(past.status === 0 && !past.output && past.labels, `past the budget the PR is labelled, not fixed:\n${past.log}`);
  const one = run({ status: "Round 1 of 1 · VERDICT: BLOCKING 1" });
  assert.ok(one.status === 0 && !one.output && one.labels, "a budget of 1 stops at round 1");
  // Extra words would shift the `read` fields, so such a line is no status line at all.
  const shifted = run({ status: "Round 1 of 3 extra · VERDICT: BLOCKING 1" });
  assert.ok(shifted.status === 0 && !shifted.output && /::warning::/.test(shifted.log), "a malformed status line is never acted on");

  // An unfinished review leaves no status line and nothing re-runs it: a person takes over.
  for (const [what, status] of [["none", "no status line here"], ["kept Reviewing…", "Round 2 of 3 · Reviewing…"],
    ["two", "Round 2 of 3 · VERDICT: CLEAN\nRound 2 of 3 · VERDICT: CLEAN"]]) {
    const r = run({ status });
    assert.ok(r.status === 0 && !r.output, `${what}: never fixed:\n${r.log}`);
    assert.ok(r.labels, `${what}: labelled needs-human`);
    assert.match(r.comment, /^\*\*Not fixed: needs-human — review run 99 left no single /, `${what}: says why`);
    assert.match(r.comment, /https:\/\/github\.com\/o\/r\/actions\/runs\/99/, `${what}: links the run`);
    assert.match(r.comment, /\*\*What to do:\*\* /, `${what}: says what to do`);
  }
});

// The one job that runs `npm test`, with nothing installed first.
test("ci.yml runs npm test before anything is installed", () => {
  const src = readWorkflow(".github/workflows/ci.yml");
  assert.match(src, /run: npm test/);
  assert.doesNotMatch(src, /npm (ci|install)/, "a step installs packages, so the no-node_modules proof is gone");
});

// tag.yml's trust step. claude-code-action refuses a commenter without write access, but hands
// Claude the issue or PR body and every comment on it; in a public repo anyone writes those.
test("the tag workflow checks who wrote the thread before Claude runs, and passes only trusted comments", () => {
  const src = readWorkflow(TAG_WORKFLOW);
  const mint = src.indexOf("uses: ./.fixdings-actions/actions/app-token");
  const trust = src.indexOf("uses: ./.fixdings-actions/actions/tag-trust");
  const claude = src.indexOf("uses: anthropics/claude-code-action@v1");
  assert.ok(mint > 0 && mint < trust && trust < claude, "the trust step runs after the mint (it reads with the token) and before Claude");
  assert.match(src, /^ {8}id: trust\n {8}uses: \.\/\.fixdings-actions\/actions\/tag-trust\n {8}with:\n {10}token: \$\{\{ steps\.app\.outputs\.token \}\}$/m);
  assert.match(src, /^ {8}id: claude\n {8}if: steps\.trust\.outputs\.allowed == 'true'\n/m, "Claude runs only when the step allows it");
  assert.match(src, /^ {10}include_comments_by_actor: \$\{\{ steps\.trust\.outputs\.actors \}\}$/m, "only the trusted commenters reach Claude");
  const yml = actionYml("tag-trust");
  assert.match(yml, /REPO_PRIVATE: \$\{\{ github\.event\.repository\.private \}\}/);
  assert.match(yml, /AUTHOR: \$\{\{ github\.event\.issue\.user\.login \|\| github\.event\.pull_request\.user\.login \}\}/,
    "an issue comment carries the thread as `issue`, a review comment as `pull_request`");
});

test("the tag trust step against a fake gh: trusted authors only, trusted comments only, private repos unchecked", () => {
  const key = (url) => url.replace(/[^A-Za-z0-9]/g, "_");
  const fakeGh = [
    "#!/bin/sh",
    'echo "$*" >> "$FAKE_DIR/calls"',
    'case "$1" in',
    "  api)",
    '    shift; jq=""; url=""; while [ $# -gt 0 ]; do case "$1" in --paginate) ;; --jq) jq=$2; shift ;; *) url=$1 ;; esac; shift; done',
    "    f=\"$FAKE_DIR/api/$(printf '%s' \"$url\" | tr -c 'A-Za-z0-9' '_')\"",
    '    [ -f "$f.fail" ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }',
    '    [ -f "$f" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }',
    '    if [ -n "$jq" ]; then exec jq -r "$jq" "$f"; else cat "$f"; fi ;;',
    '  issue|pr) [ "$2" = comment ] || exit 1; echo "$1 $3" > "$FAKE_DIR/target"; while [ $# -gt 0 ]; do [ "$1" = --body ] && printf "%s" "$2" > "$FAKE_DIR/comment"; shift; done ;;',
    "esac",
  ].join("\n");
  const c = (login, author_association) => ({ user: { login }, author_association });
  const run = ({ priv = "false", author = "owner", assoc = "OWNER", isPr = "false", api = {}, fail = [] } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "tag-trust-"));
    try {
      writeFileSync(join(dir, "gh"), fakeGh);
      chmodSync(join(dir, "gh"), 0o755);
      mkdirSync(join(dir, "api"));
      const base = { "repos/o/r/issues/5/comments?per_page=100": [] };
      if (isPr === "true") Object.assign(base, { "repos/o/r/pulls/5/comments?per_page=100": [], "repos/o/r/pulls/5/reviews?per_page=100": [] });
      for (const [url, v] of Object.entries({ ...base, ...api })) writeFileSync(join(dir, "api", key(url)), JSON.stringify(v));
      for (const url of fail) writeFileSync(join(dir, "api", key(url) + ".fail"), "");
      writeFileSync(join(dir, "out"), "");
      const r = spawnSync("bash", ["--noprofile", "--norc"], {
        input: actionScript("tag-trust"), encoding: "utf8", cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, TMPDIR: dir, GITHUB_ACTION_PATH: actionPath("tag-trust"),
          GITHUB_OUTPUT: join(dir, "out"), GH_TOKEN: "x", GH_REPO: "o/r", REPO_PRIVATE: priv, ACTOR: "asker",
          NUMBER: "5", AUTHOR: author, AUTHOR_ASSOCIATION: assoc, IS_PR: isPr },
      });
      const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
      const out = Object.fromEntries(read("out").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      return { status: r.status, log: r.stdout + r.stderr, out, actors: (out.actors ?? "").split(",").filter(Boolean).sort(),
        comment: read("comment"), target: read("target").trim(), calls: read("calls") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // A private repo: unchecked, as before — every comment, no read.
  const priv = run({ priv: "true", author: "jane-doe", assoc: "NONE" });
  assert.ok(priv.status === 0 && priv.out.allowed === "true" && priv.out.actors === "" && !priv.calls, `a private repo is not checked:\n${priv.log}`);
  // Only an explicit `false` is public, but an unread visibility is checked like one.
  assert.equal(run({ priv: "", author: "jane-doe", assoc: "NONE" }).out.allowed, "false", "an unread visibility is checked");

  // An outsider's issue: not run, and one comment says why.
  const outsider = run({ author: "jane-doe", assoc: "NONE" });
  assert.equal(outsider.status, 0, outsider.log);
  assert.equal(outsider.out.allowed, "false");
  assert.equal(outsider.target, "issue 5");
  assert.match(outsider.comment, /^\*\*Claude did not run:\*\* this repository is public, and this issue was opened by `jane-doe`/);
  assert.match(outsider.calls, /collaborators\/jane-doe\/permission/, "an untrusted association is read again as a permission");
  assert.doesNotMatch(outsider.calls, /comments/, "an outsider's thread is not read");
  for (const assoc of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", ""]) {
    assert.equal(run({ author: "jane-doe", assoc }).out.allowed, "false", `${assoc || "(empty)"} is an outsider`);
  }
  for (const author of ["renovate[bot]", "dependabot[bot]", "github-actions[bot]"]) {
    const r = run({ author, assoc: "NONE" });
    assert.ok(r.out.allowed === "false" && !/permission/.test(r.calls), `${author} is not a fixdings app, and a bot is never read as a collaborator`);
  }
  const outsiderPr = run({ author: "jane-doe", assoc: "NONE", isPr: "true" });
  assert.ok(outsiderPr.out.allowed === "false" && outsiderPr.target === "pr 5", "an outsider's PR is refused on the PR");
  assert.match(outsiderPr.comment, /this pull request was opened by `jane-doe`/);

  // Trusted authors: owner, member, collaborator, write access, a fixdings app.
  for (const assoc of ["OWNER", "MEMBER", "COLLABORATOR"]) assert.equal(run({ author: "a", assoc }).out.allowed, "true", `${assoc} is trusted`);
  for (const app of ["fixdings[bot]", "fixdings-approval[bot]", "fixdings-releaser[bot]"]) {
    assert.equal(run({ author: app, assoc: "NONE" }).out.allowed, "true", `${app} is trusted`);
  }
  for (const [permission, allowed] of [["admin", "true"], ["write", "true"], ["read", "false"], ["none", "false"]]) {
    const r = run({ author: "hidden", assoc: "CONTRIBUTOR", api: { "repos/o/r/collaborators/hidden/permission": { permission } } });
    assert.equal(r.out.allowed, allowed, `${permission} access: ${allowed}`);
  }

  // Only trusted commenters, plus the one who asked; never an outsider, never empty.
  const thread = run({ api: { "repos/o/r/issues/5/comments?per_page=100": [
    c("owner", "OWNER"), c("member2", "MEMBER"), c("jane-doe", "NONE"), c("hidden", "CONTRIBUTOR"), c("fixdings[bot]", "NONE"),
    c("renovate[bot]", "NONE"), c("asker", "COLLABORATOR"), c("member2", "MEMBER"),
  ], "repos/o/r/collaborators/hidden/permission": { permission: "write" } } });
  assert.equal(thread.status, 0, thread.log);
  assert.deepEqual(thread.actors, ["asker", "fixdings[bot]", "hidden", "member2", "owner"], thread.log);
  assert.match(thread.log, /Comments left out \(not trusted\): (?:jane-doe renovate\[bot\]|renovate\[bot\] jane-doe)\./);
  assert.ok(!thread.comment, "a trusted thread gets no refusal comment");
  assert.deepEqual(run().actors, ["asker"], "with no comments the list still names the asker: an empty one passes every comment");

  // A PR: its review comments and reviews are read too.
  const pr = run({ isPr: "true", author: "fixdings[bot]", assoc: "NONE", api: {
    "repos/o/r/pulls/5/comments?per_page=100": [c("reviewer", "MEMBER"), c("drive-by", "NONE")],
    "repos/o/r/pulls/5/reviews?per_page=100": [c("approver", "COLLABORATOR"), c("stranger", "CONTRIBUTOR")],
  } });
  assert.deepEqual(pr.actors, ["approver", "asker", "reviewer"], pr.log);

  // A failed read fails the job, so Claude never runs on an unchecked thread.
  const unreadComments = run({ fail: ["repos/o/r/issues/5/comments?per_page=100"] });
  assert.ok(unreadComments.status !== 0 && unreadComments.out.allowed === undefined, `a failed comment read fails:\n${unreadComments.log}`);
  const unreadPerm = run({ author: "x", assoc: "NONE", fail: ["repos/o/r/collaborators/x/permission"] });
  assert.ok(unreadPerm.status !== 0 && unreadPerm.out.allowed === undefined, "a failed permission read is not a 404");
  const unreadCommenter = run({ api: { "repos/o/r/issues/5/comments?per_page=100": [c("y", "NONE")] }, fail: ["repos/o/r/collaborators/y/permission"] });
  assert.ok(unreadCommenter.status !== 0 && unreadCommenter.out.allowed === undefined, "a commenter's failed permission read fails too");
});
