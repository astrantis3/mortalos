import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { classify, onlyDocuments, verifiedBase } from "../scripts/ci-scope.mjs";
import { execute, suites } from "../scripts/ci-suite.mjs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const { scripts } = JSON.parse(read("package.json"));
const workflow = read(".github/workflows/verify.yml");
const base = "1".repeat(40), head = "2".repeat(40), merge = "3".repeat(40);
const repo = "astrantis3/mortalos";
const record = path => ":100644 100644 " + base + " " + head + " M\0" + path + "\0";
const env = { CI_BASE: base, CI_HEAD: head, GITHUB_SHA: merge,
  GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
const evidence = { name: "Verify", id: 99, event: "push", path: ".github/workflows/verify.yml",
  status: "completed", conclusion: "success", head_sha: base, head_branch: "main",
  repository: { full_name: repo }, head_repository: { full_name: repo } };
const runs = (update = {}) => ({ total_count: 1, workflow_runs: [{ ...evidence, ...update }] });
const request = async () => ({ ok: true, json: async () => runs() });
const git = (op, arg) => {
  if (op === "rev-parse") return arg === "HEAD" ? merge : "same-tree";
  if (op === "show") return base + " " + head;
  if (op === "merge-base") return base;
  if (op === "diff") return record("README.md");
  throw Error(op);
};

test("document classifier requires an exact complete path and regular file metadata", () => {
  for (const doc of ["README.md", "README.ko.md", "docs/ENGINEERING_REFERENCE.md",
    "agents/codex-protocol-kernel/WORKLOG.md", "agents/codex-protocol-kernel/HANDOFF.md"]) {
    assert(onlyDocuments(Buffer.from(record(doc))));
    assert(onlyDocuments(record(doc).replace("100644 100644 " + base, "000000 100644 " + "0".repeat(40)).replace(" M\0", " A\0")));
  }
  for (const path of ["README.md\nsrc/m.mjs", "package.json", "package-lock.json", "docs/PROTOCOL.md",
    "scripts/ci-scope.mjs", "agents/README.md", ".github/workflows/verify.yml", "README.MD", "README.md.js"])
    assert(!onlyDocuments(record("README.md") + record(path)), path);
  const good = record("README.md");
  for (const bad of ["", good.slice(0, -1), good + "junk\0", good.replace(" M", " R100"),
    good.replace(" M", " D"), good.replace("100644", "120000"), good.replace("100644", "100755")])
    assert(!onlyDocuments(bad));
});

test("only a main PR with matching ancestry, synthetic merge tree and base evidence is eligible", async () => {
  assert.equal(await classify(env, git, request), "docs");
  for (const override of [{ GITHUB_EVENT_NAME: "push" }, { CI_BASE: "" }, { GITHUB_BASE_REF: "dev" },
    { GITHUB_REPOSITORY: "fork/mortalos" }, { GITHUB_SHA: head }, { CI_HEAD: base }])
    assert.equal(await classify({ ...env, ...override }, git, request), "full");
  for (const [command, value] of [["show", head], ["merge-base", head], ["diff", record("src/kernel.mjs")]])
    assert.equal(await classify(env, (op, ...args) => op === command ? value : git(op, ...args), request), "full");
  assert.equal(await classify(env, (op, arg) => arg === head + "^{tree}" ? "changed" : git(op, arg), request), "full");
  await assert.rejects(classify(env, () => { throw Error("incomplete git evidence"); }, request));
  for (const unavailable of [async () => ({ ok: false }), async () => { throw Error("offline"); },
    async () => ({ ok: true, json: async () => runs({ conclusion: "failure" }) })])
    assert.equal(await classify(env, git, unavailable), "full");
  for (const override of [{ event: "pull_request" }, { status: "in_progress" }, { conclusion: "cancelled" },
    { head_sha: head }, { head_branch: "dev" }, { path: "untrusted.yml" }, { repository: {} }, { head_repository: {} }])
    assert(!verifiedBase(runs(override), base));
  assert(!verifiedBase({ ...runs(), total_count: 2 }, base));
});

test("full matrix exactly covers npm test, all serialized placement files and browser scripts", () => {
  const { docs, ...full } = suites(scripts);
  const tasks = Object.values(full).flat().map(args => args.join(" "));
  const commands = scripts.test.split(" && ");
  assert.equal(commands.length, 49);
  assert.equal(commands.filter(c => c === "npm run test:p2p-placement").length, 1);
  const [node, ...browsers] = scripts["test:p2p-placement"].split(" && ");
  const prefix = "node --test --test-concurrency=1 ";
  const files = node.slice(prefix.length).split(" ");
  assert.equal(files.length, 22);
  assert.equal(browsers.length, 4);
  assert(full.placement.some(args => args.includes("test/webrtc-reachability.test.mjs")));
  assert(full.placement.some(args => args.includes("test/file-pilot.test.mjs")));
  assert(full.differential.some(args =>
    args.join(" ") === "node scripts/verify-webrtc-reachability-chromium.mjs"));
  assert.deepEqual(tasks.filter(c => c.startsWith(prefix)).flatMap(c => c.slice(prefix.length).split(" ")).sort(), files.sort());
  assert.deepEqual(tasks.filter(c => !c.startsWith(prefix)).sort(),
    [...commands.filter(c => c !== "npm run test:p2p-placement"), ...browsers].sort());
  assert(tasks.includes("npm run verify:participant-core"));
  for (const task of ["verify:links", "verify:spec", "verify:sdk-package", "test:governance", "verify:ruleset-policy"])
    assert(docs.some(args => args[2] === task));
  const matrix = workflow.match(/suite: .*'(\[.*?\])' \|\| '(\[.*?\])'/u);
  assert.deepEqual(JSON.parse(matrix[1]), ["docs"]);
  assert.deepEqual(JSON.parse(matrix[2]).sort(), [...Object.keys(full), "coverage"].sort());
  assert.throws(() => suites({ ...scripts, test: scripts.test + " && unexpected" }));
  assert.throws(() => suites({ ...scripts, "test:p2p-placement": scripts["test:p2p-placement"].replace("concurrency=1", "concurrency=2") }));
});

test("runner rejects failed, signalled and missing commands without running a successor", () => {
  for (const failure of [{ status: 1 }, { status: null, signal: "SIGTERM" }, { error: Error("not found") }]) {
    let calls = 0;
    assert.throws(() => execute([["node", "first"], ["node", "second"]], () => { calls++; return failure; }));
    assert.equal(calls, 1);
  }
});

test("PR cancellation, audit, browser security, receipt checks and main release keep their boundaries", () => {
  assert.match(workflow, /group: verify-.*github\.event_name.*github\.event\.pull_request\.number \|\| github\.run_id/u);
  assert.match(workflow, /cancel-in-progress: .*github\.event_name == 'pull_request' && github\.run_attempt == 1/u);
  assert.match(workflow, /permissions:\n  contents: read\n\n/u);
  assert.doesNotMatch(workflow, /continue-on-error|paths-ignore|persist-credentials: true/u);
  assert.match(workflow, /git show "\$CI_BASE:scripts\/ci-scope\.mjs" > "\$RUNNER_TEMP\/ci-scope\.mjs"/u);
  assert.match(workflow, /npm audit --audit-level=moderate[\s\S]*browser-parity:\n    needs: preflight[\s\S]*checks:\n    needs: preflight/u);
  for (const task of ["test:browser-capabilities", "test:browser-parity", "test:chromium", "verify:lab",
    "verify:transport", "test:coverage", "verify:baseline", "verify:s1", "verify:s2", "verify:s3", "verify:s4"])
    assert(workflow.includes("run: npm run " + task + "\n"), task);
  assert.match(workflow, /protocol:\n    needs: \[preflight, checks\]\n    if: always\(\)/u);
  assert.match(workflow, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\n    needs: \[browser-parity, protocol\]/u);
});

test("aggregate shell accepts only completed checks and disallows a docs-only main release", () => {
  const guard = workflow.split("  protocol:\n")[1].split("        run: |\n")[1].split('          echo "Verified scope')[0];
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  for (const [before, checks, scope, event, ok] of [
    ["success", "success", "full", "push", true], ["success", "success", "docs", "pull_request", true],
    ["success", "success", "docs", "push", false], ["success", "success", "", "pull_request", false],
    ...["failure", "cancelled", "skipped", ""].flatMap(state => [
      [state, "success", "full", "pull_request", false], ["success", state, "full", "pull_request", false]])
  ]) {
    const result = spawnSync(bash, ["-ec", guard], {
      env: { ...process.env, PREFLIGHT: before, CHECKS: checks, SCOPE: scope, GITHUB_EVENT_NAME: event }
    });
    if (result.error) throw result.error;
    assert.equal(result.status, ok ? 0 : 1);
  }
});
