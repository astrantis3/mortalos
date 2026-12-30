import { execFileSync } from "node:child_process";
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeFileSync
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createWebRtcReachabilityCampaign, verifyWebRtcReachabilityDeployment,
  verifyWebRtcReachabilityObservationAgainstPlan, verifyWebRtcReachabilityPlanBytes,
  verifyWebRtcReachabilityObservationBytes, WEBRTC_REACHABILITY_LIMITS
} from "../lab/transport/webrtc-reachability.mjs";
import { REACHABILITY_EVIDENCE_BYTES } from "../lab/transport/webrtc-replay.mjs";

function requireInput(condition, label) {
  if (!condition) throw new Error("R2 campaign: " + label);
}

function read(path, limit) {
  requireInput(lstatSync(path).isFile(), "regular file required");
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.size > 0 && stat.size <= limit, "invalid file size");
    const bytes = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      requireInput(count > 0, "incomplete input");
      offset += count;
    }
    requireInput(fstatSync(fd).size === offset, "input size changed");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function directory(path) {
  requireInput(lstatSync(path).isDirectory(), "directory required");
  return readdirSync(path);
}

function loadPlan(root, expectedId) {
  const bytes = read(join(root, "plan.json"), WEBRTC_REACHABILITY_LIMITS.plan_bytes);
  const { plan } = verifyWebRtcReachabilityPlanBytes(bytes);
  requireInput(plan.plan_id === expectedId, "preregistered plan ID mismatch");
  return { bytes, plan };
}

// The slot directory is claimed exclusively. An interrupted write leaves an
// incomplete attempt that fails verification and cannot be retried in place.
export function recordAttempt(root, expectedId, observationBytes, evidenceBytes) {
  const { bytes } = loadPlan(root, expectedId);
  const { observation } = verifyWebRtcReachabilityObservationAgainstPlan(
    bytes, observationBytes, evidenceBytes
  );
  const attempts = join(root, "attempts");
  directory(attempts);
  const slot = join(attempts, observation.profile + "-" + observation.attempt);
  mkdirSync(slot, { mode: 0o700 });
  const options = { flag: "wx", mode: 0o600, flush: true };
  writeFileSync(join(slot, "observation.json"), observationBytes, options);
  if (evidenceBytes !== undefined) writeFileSync(join(slot, "evidence.json"), evidenceBytes, options);
  writeFileSync(join(slot, "observation.id"), observation.observation_id, options);
  return observation.observation_id;
}

export function verifyCampaignDirectory(root, expectedId) {
  const { bytes, plan } = loadPlan(root, expectedId);
  const campaign = createWebRtcReachabilityCampaign(bytes);
  const attempts = join(root, "attempts");
  const slots = directory(attempts);
  const expected = plan.profiles.flatMap(({ profile, attempts: count }) =>
    Array.from({ length: count }, (_, i) => profile + "-" + (i + 1)));
  requireInput(slots.length === expected.length && expected.every(name => slots.includes(name)),
    "expected exactly 80 registered slots");
  for (const name of expected) {
    const slot = join(attempts, name);
    const files = directory(slot);
    const hasProof = files.includes("evidence.json");
    requireInput(files.length === (hasProof ? 3 : 2), "unexpected slot contents");
    const publicBytes = read(join(slot, "observation.json"), WEBRTC_REACHABILITY_LIMITS.observation_bytes);
    const { observation } = verifyWebRtcReachabilityObservationBytes(publicBytes);
    requireInput(observation.profile + "-" + observation.attempt === name, "slot mismatch");
    const proof = hasProof ? read(join(slot, "evidence.json"), REACHABILITY_EVIDENCE_BYTES) : undefined;
    const id = campaign.record(publicBytes, proof);
    requireInput(id === Buffer.from(read(join(slot, "observation.id"), 50)).toString("utf8"),
      "observation ID was replaced");
  }
  return campaign.finish();
}

async function checkDeployment(root, expectedId) {
  const { bytes, plan } = loadPlan(root, expectedId);
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  requireInput(git("rev-parse", "HEAD") === plan.deployment.source_commit &&
    git("rev-parse", "HEAD^{tree}") === plan.deployment.source_tree &&
    git("status", "--porcelain") === "", "use a clean checkout of the planned revision");
  const { verifyDeployedLab } = await import("./verify-deployed-lab.mjs");
  const actual = await verifyDeployedLab({
    url: process.env.MORTALOS_LAB_URL, expectedCommit: plan.deployment.source_commit
  });
  return verifyWebRtcReachabilityDeployment(bytes, {
    source_commit: actual.source_commit, source_tree: git("rev-parse", "HEAD^{tree}"),
    asset_digest: actual.asset_digest
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, root, expectedId, observation, evidence, ...extra] = process.argv.slice(2);
  requireInput(root && expectedId && !extra.length, "expected mode, directory and pinned plan ID");
  if (mode === "record" && observation) {
    const bytes = read(observation, WEBRTC_REACHABILITY_LIMITS.observation_bytes);
    const proof = evidence ? read(evidence, REACHABILITY_EVIDENCE_BYTES) : undefined;
    console.log(recordAttempt(root, expectedId, bytes, proof));
  } else if (mode === "verify" && !observation) {
    const result = verifyCampaignDirectory(root, expectedId);
    console.log(JSON.stringify(result));
    if (result.outcome !== "pass") process.exitCode = 1;
  } else if (mode === "deployment" && !observation) {
    console.log(JSON.stringify(await checkDeployment(root, expectedId)));
  } else {
    throw new Error("Usage: verify-r2-campaign.mjs record|verify|deployment DIR PLAN_ID [OBS [PROOF]]");
  }
}
