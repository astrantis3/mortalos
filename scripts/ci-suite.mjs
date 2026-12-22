import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Keep npm test as the local entry point and the single source of CI membership.
// Each runner has a fresh checkout. Only split at independent process boundaries.
const isolated = new Map([
  ["confidential-journal-v2", "journal"],
  ["lineage-placement", "lineage"],
  ["placement-repair-executor", "executor"],
  ["placement-repair-batch", "batch"],
  ["placement-repair-schedule", "schedule"]
]);
const docsChecks = new Set([
  "verify:license", "verify:spec", "verify:links", "verify:protocol-profile",
  "verify:security-boundaries", "verify:ruleset-policy", "test:reviewer-attestation",
  "test:governance", "test:release-candidate", "test:baseline-receipt",
  "test:s1-receipt", "test:s2-receipt", "test:s3-receipt", "test:s4-receipt", "verify:sdk-package"
]);
export function suites(scripts) {
  const jobs = { core: [], quorum: [], placement: [], journal: [], lineage: [],
    executor: [], batch: [], schedule: [], differential: [], confidential: [], docs: [] };
  for (const command of scripts.test.split(" && ")) {
    const match = /^npm run ([a-z0-9:-]+)$/u.exec(command);
    assert(match && typeof scripts[match[1]] === "string", "Unsupported npm test command: " + command);
    const name = match[1];
    if (docsChecks.has(name)) jobs.docs.push(["npm", "run", name]);
    if (name !== "test:p2p-placement") {
      jobs[name === "test:durable-quorum" ? "quorum" : "core"].push(["npm", "run", name]);
      continue;
    }
    const [nodeTests, ...browsers] = scripts[name].split(" && ");
    const args = nodeTests.split(" ");
    const prefix = ["node", "--test", "--test-concurrency=1"];
    assert.deepEqual(args.slice(0, 3), prefix);
    const placement = [...prefix];
    for (const file of args.slice(3)) {
      const parsed = /^test\/([a-z0-9-]+)\.test\.mjs$/u.exec(file);
      assert(parsed, "Invalid placement test path: " + file);
      const lane = isolated.get(parsed[1]);
      if (lane) jobs[lane].push([...prefix, file]);
      else placement.push(file);
    }
    assert(placement.length > prefix.length);
    jobs.placement.push(placement);
    for (const browser of browsers) {
      assert.match(browser, /^node scripts\/[a-z0-9-]+\.mjs$/u);
      const lane = browser === "node scripts/verify-confidential-placement-chromium.mjs" ? "confidential" : "differential";
      jobs[lane].push(browser.split(" "));
    }
  }
  for (const [key, commands] of Object.entries(jobs)) assert(commands.length, "Empty suite: " + key);
  assert.equal(jobs.docs.length, docsChecks.size);
  return jobs;
}

export function execute(commands, start = spawnSync) {
  for (const [bin, ...args] of commands) {
    console.log("::group::" + [bin, ...args].join(" "));
    const result = start(bin, args, { stdio: "inherit" });
    console.log("::endgroup::");
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error([bin, ...args].join(" ") + " failed: " + (result.signal ?? result.status));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  const plan = suites(scripts);
  const suite = process.argv[2];
  assert(Object.hasOwn(plan, suite), "Unknown suite");
  execute(plan[suite]);
}
