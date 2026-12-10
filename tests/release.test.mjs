// The release workflow: every push to main tags the next version, moves the floating major and
// publishes a release. The version is scripts/release-version.sh's, run here against throwaway
// git repos; the workflow around it is checked for the parts that decide what reaches callers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPO_DIR, repoFile, test } from "./helpers.mjs";

console.log();
console.log("release workflow");

const SCRIPT = join(REPO_DIR, "scripts/release-version.sh");
const WORKFLOW = ".github/workflows/release.yml";
const releaseStep = () => repoFile(WORKFLOW).match(/run: \|\n((?: {10}.*\n| *\n)*)/)[1].replace(/^ {10}/gm, "");

// A repo with the given tag on its first commit (or each of several tags on a commit of its own,
// in order) and these commits after it, isolated from the user's git config (signing, hooks,
// templates). A commit is a message, which changes a shipped file, or [message, path].
const SHIPPED_FILE = "actions/x/run.sh";
const release = (tags, messages) => {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  const env = {
    PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  try {
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "chore: init");
    for (const [i, tag] of [tags].flat().filter(Boolean).entries()) {
      if (i > 0) git("commit", "-q", "--allow-empty", "-m", `chore: ${tag}`);
      git("tag", "-a", tag, "-m", tag);
    }
    for (const [i, c] of messages.entries()) {
      const [m, path] = [c].flat().concat(SHIPPED_FILE);
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), `${i}\n`, { flag: "a" });
      git("add", "--", path);
      git("commit", "-q", "-m", m);
    }
    const out = join(dir, "out");
    writeFileSync(out, "");
    const r = spawnSync("bash", [SCRIPT], { cwd: dir, env: { ...env, GITHUB_OUTPUT: out }, encoding: "utf8" });
    const output = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("=")));
    return { status: r.status, log: r.stdout + r.stderr, ...output };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("a fix, a docs change or a chore is a patch release", () => {
  for (const m of ["fix: verify step pages all comments (#3)", "docs: README", "chore: sync", "refactor(gate): split"]) {
    const r = release("v1.0.0", [m]);
    assert.equal(r.status, 0, r.log);
    assert.deepEqual([r.version, r.previous, r.major], ["v1.0.1", "v1.0.0", "v1"], m);
  }
});

test("a feat is a minor release, and wins over fixes in the same push", () => {
  assert.equal(release("v1.0.3", ["feat: release workflow (#4)"]).version, "v1.1.0");
  assert.equal(release("v1.0.3", ["feat(review): x"]).version, "v1.1.0", "a scope is still a feat");
  assert.equal(release("v1.0.3", ["fix: a", "feat: b", "docs: c"]).version, "v1.1.0");
});

test("a breaking change is a new major, by a `!` in the subject", () => {
  for (const msgs of [["feat!: rename the reusable workflows (#5)"], ["refactor(actions)!: x"], ["fix: a", "feat!: b"]]) {
    const r = release("v1.4.2", msgs);
    assert.deepEqual([r.version, r.major], ["v2.0.0", "v2"], JSON.stringify(msgs));
  }
});

// The subject is the PR title the release check judged; the body is the PR's description or its
// commits, and nothing in it may move the release.
test("nothing in a commit body moves the release", () => {
  assert.equal(release("v1.0.0", ["fix: x (#6)\n\n* feat: first try\n* feat!: second try"]).version, "v1.0.1",
    "a squash body's listed commits");
  assert.equal(release("v1.0.0", ["fix: typo\n\nBREAKING CHANGE: none"]).version, "v1.0.1", "a breaking-change footer");
  assert.equal(release("v1.0.0", ["fix: x\n\nfeat: y"]).version, "v1.0.1", "a feat line");
  assert.equal(release("v1.0.0", ["fix: handle feat!: in a message"]).version, "v1.0.1", "a mid-line `!`");
});

test("the base is the highest version, not the newest tag or a text sort", () => {
  // v1.10.0, then a later v1.9.4: by date or by text the base would be v1.9.4.
  assert.equal(release(["v1.10.0", "v1.9.4"], ["fix: x"]).version, "v1.10.1");
  // A floating major beside the versions is not a version.
  assert.equal(release(["v1.0.0", "v1"], ["fix: x"]).version, "v1.0.1");
});

test("an already released HEAD is written out again, to finish it; no tag at all is an error", () => {
  const same = release(["v1.0.0", "v1.0.1"], []);
  assert.equal(same.status, 0, same.log);
  assert.deepEqual([same.version, same.previous, same.major], ["v1.0.1", "v1.0.0", "v1"],
    "a re-run of a tagged commit names its own version, so the step can finish what is missing");
  assert.equal(release("v1.0.0", []).previous, "", "the first release has no previous version");
  const none = release("", ["feat: x"]);
  assert.equal(none.status, 1);
  assert.match(none.log, /::error::No vX\.Y\.Z tag/);
});

// Only a change a caller runs releases; anything else waits, and still counts in the next bump.
test("a merge that changes nothing a caller runs releases nothing", () => {
  for (const path of ["README.md", "tests/x.test.mjs", "scripts/x.sh", ".claude/rules/x.md", ".github/workflows/ci.yml",
    ".github/workflows/claude-auto-merge.yml"]) {
    const r = release("v1.0.0", [["fix: x", path]]);
    assert.equal(r.status, 0, r.log);
    assert.equal(r.version, undefined, `${path} is not shipped`);
    assert.match(r.log, /Nothing a caller runs changed since v1\.0\.0/);
  }
  const src = repoFile("scripts/release-version.sh");
  const shipped = src.match(/^SHIPPED=\(\n([\s\S]*?)^\)$/m)[1].trim().split(/\s+/);
  for (const path of shipped) {
    const file = path.endsWith("/") ? `${path}x` : path;
    assert.equal(release("v1.0.0", [["fix: x", file]]).version, "v1.0.1", `${file} is shipped`);
  }
  // Every reusable workflow is shipped: a new one must be added to the list.
  const reusable = readdirSync(join(REPO_DIR, ".github/workflows"))
    .filter((n) => /^ {2}workflow_call:$/m.test(repoFile(`.github/workflows/${n}`))).map((n) => `.github/workflows/${n}`);
  assert.deepEqual(shipped.filter((p) => p.startsWith(".github/")).sort(), reusable.sort(), "SHIPPED lists every reusable workflow");
  assert.ok(shipped.includes("actions/") && shipped.includes("callers/"), "the actions and the callers are shipped");
  // A docs-only feat waits, and its subject moves the next shipped release.
  assert.equal(release("v1.0.0", [["feat: docs", "README.md"], "fix: x"]).version, "v1.1.0", "the waiting feat still counts");
});

test("the release workflow tests, then tags main, moves the major under a lease and writes notes", () => {
  const src = repoFile(WORKFLOW);
  assert.match(src, /^on:\n {2}push:\n {4}branches: \[main\]\n/m, "releases only from main");
  // The gate merges with the app token, which starts a push run like a person's merge.
  assert.doesNotMatch(src, /workflow_run/, "a gate merge releases through its push");
  assert.match(src, /^ {2}workflow_dispatch:$/m, "a release can be re-run by hand");
  assert.match(src, /^permissions:\n {2}contents: read\n\n/m, "github.token only checks out");
  // The tags and the release go out as fixdings-releaser, so what they trigger needs no approval.
  assert.match(src, /^ {10}client-id: \$\{\{ vars\.FIXDINGS_RELEASER_APP_CLIENT_ID \}\}\n {10}private-key: \$\{\{ secrets\.FIXDINGS_RELEASER_APP_PRIVATE_KEY \}\}\n {10}permission-contents: write\n/m,
    "tags and releases as the releaser app, nothing more");
  assert.match(src, /^ {10}token: \$\{\{ steps\.app\.outputs\.token \}\}$/m, "the tag push uses the app token");
  assert.match(src, /^ {10}GH_TOKEN: \$\{\{ steps\.app\.outputs\.token \}\}$/m, "the release is created with the app token");
  assert.match(src, /cancel-in-progress: false/, "a release run is never cancelled mid-push");
  assert.match(src, /fetch-depth: 0/, "the bump reads every message since the last tag");
  assert.ok(src.indexOf("run: npm test") !== -1 && src.indexOf("run: npm test") < src.indexOf("run: bash scripts/release-version.sh"),
    "the suite runs before anything is tagged");
  assert.match(src, /if: steps\.next\.outputs\.version != ''/, "nothing is tagged when HEAD is behind the last release");
  assert.match(src, /git push --atomic --force-with-lease="refs\/tags\/\$MAJOR:\$old" origin "refs\/tags\/\$VERSION" "refs\/tags\/\$MAJOR"/,
    "the version and the major land together, the major only from the value just read");
  assert.doesNotMatch(src, /git push (?:-f|--force)(?:\s|$)/, "no plain force push");
  assert.match(src, /gh release create "\$VERSION" --verify-tag/, "the release is for the tag just pushed");
  assert.match(src, /notes\+=\(--notes-start-tag "\$PREVIOUS"\)/, "notes cover the PRs since the previous version");
  const r = spawnSync("bash", ["-n"], { input: releaseStep(), encoding: "utf8" });
  assert.equal(r.status, 0, `the release step is not valid shell\n${r.stderr}`);
});

// The release step run as shipped, against a bare repo standing in for origin and a fake `gh`.
test("the release step tags, moves the major and publishes, all-or-nothing, and finishes on a re-run", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-step-"));
  const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", FAKE_DIR: dir };
  const work = join(dir, "work");
  const sh = (cmd, cwd = work) => spawnSync("bash", ["-c", cmd], { cwd, env, encoding: "utf8" });
  const git = (cmd, cwd = work) => {
    const r = sh(`git ${cmd}`, cwd);
    assert.equal(r.status, 0, `git ${cmd}: ${r.stderr}`);
    return r.stdout.trim();
  };
  // `gh release view` fails until `gh release create` has made the release.
  writeFileSync(join(dir, "gh"), '#!/bin/sh\ncase "$2" in\n  view) [ -f "$FAKE_DIR/release-$3" ] ;;\n  create) echo "$*" >> "$FAKE_DIR/created"; touch "$FAKE_DIR/release-$3" ;;\nesac\n');
  chmodSync(join(dir, "gh"), 0o755);
  const run = (v) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail"], {
    input: releaseStep(), cwd: work, encoding: "utf8",
    env: { ...env, GH_TOKEN: "x", VERSION: v.version, PREVIOUS: v.previous, MAJOR: v.major } });
  const remote = (ref) => sh(`git ls-remote origin refs/tags/${ref} | cut -f1`).stdout.trim();
  try {
    git("init -q --bare origin.git", dir);
    git(`clone -q ${join(dir, "origin.git")} work`, dir);
    git("commit -q --allow-empty -m 'chore: init'");
    git("tag -a v1.0.0 -m v1.0.0");
    // Annotated, as a hand-made major would be: ls-remote then also lists its peeled `^{}` line,
    // which `--refs` must keep out of the lease.
    git("tag -a v1 -m v1");
    git("push -q origin HEAD:main refs/tags/v1.0.0 refs/tags/v1");
    git("commit -q --allow-empty -m 'fix: x'");
    const head = git("rev-parse HEAD");
    const v = { version: "v1.0.1", previous: "v1.0.0", major: "v1" };

    // v1 is not where this run last read it (someone moved it by hand): the lease refuses the
    // push, and NOTHING lands — not even the version tag.
    const stale = releaseStep().replace('old=$(git ls-remote --refs origin "refs/tags/$MAJOR" | cut -f1)', "old=0000000000000000000000000000000000000001");
    assert.notEqual(stale, releaseStep(), "the step's lease read changed spelling — this test rewrites it");
    const blocked = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail"], {
      input: stale, cwd: work, encoding: "utf8", env: { ...env, GH_TOKEN: "x", VERSION: v.version, PREVIOUS: v.previous, MAJOR: v.major } });
    assert.notEqual(blocked.status, 0, "a stale lease must fail the run");
    assert.equal(remote("v1.0.1"), "", "atomic: the version tag must not land without the major");
    assert.ok(!existsSync(join(dir, "created")), "and no release is published");

    const first = run(v);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(remote("v1.0.1"), "the version tag is pushed");
    assert.equal(remote("v1"), head, "the floating major points at the release");
    assert.match(readFileSync(join(dir, "created"), "utf8"), /^release create v1\.0\.1 --verify-tag --title v1\.0\.1 --generate-notes --notes-start-tag v1\.0\.0$/m);

    // A re-run of the same commit finishes nothing twice.
    const again = run(v);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(readFileSync(join(dir, "created"), "utf8").trim().split("\n").length, 1, "the release is published once");
    assert.match(again.stdout, /Release v1\.0\.1 is already published/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
