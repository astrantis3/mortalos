// C runs in a fresh container without networking, browser profiles or signing keys.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isCanonical, parseJsonBytes } from "../../src/codec.mjs";
import { decodeBase64Url, equalBytes } from "../../src/bytes.mjs";
import { verifyContinuityCapsule } from "../../src/capsule.mjs";
import { createReachabilityEvidence } from "../../lab/transport/webrtc-replay.mjs";
import {
  createWebRtcReachabilityObservation, verifyWebRtcReachabilityObservationAgainstPlan,
  verifyWebRtcReachabilityDeployment, verifyWebRtcReachabilityPlanBytes
} from "../../lab/transport/webrtc-reachability.mjs";

function read(dir, name, limit) {
  const path = join(dir, name);
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size > 0 && stat.size <= limit);
  return new Uint8Array(readFileSync(path));
}
function document(dir, name) {
  const bytes = read(dir, name, 4194304);
  const value = parseJsonBytes(bytes, { maxBytes: 4194304, maxDepth: 12 });
  assert(isCanonical(bytes, value));
  return value;
}
function material(result) {
  const capsule_bytes = decodeBase64Url(result.capsule);
  const verified = verifyContinuityCapsule(capsule_bytes);
  assert.equal(result.head_hash, verified.head_hash);
  assert.equal(result.organism_id, verified.organism_id);
  assert.equal(result.state_root, verified.state_root);
  return {
    capsule_bytes, copies: result.copies.map(copy => decodeBase64Url(copy)),
    provider_receipts: result.provider_receipts
  };
}
function verify(dir, size, profile) {
  const planBytes = read(dir, "plan.json", 16384);
  const { plan } = verifyWebRtcReachabilityPlanBytes(planBytes);
  const manifest = JSON.parse(readFileSync("dist/lab/asset-manifest.json", "utf8"));
  assert.equal(manifest.source_commit, process.env.MORTALOS_SOURCE_COMMIT);
  verifyWebRtcReachabilityDeployment(planBytes, {
    source_commit: manifest.source_commit, source_tree: process.env.MORTALOS_SOURCE_TREE,
    asset_digest: manifest.asset_digest
  });
  const trial = document(dir, "trial.json");
  assert.equal(trial.preflight, true);
  assert.equal(trial.plan_id, plan.plan_id);
  assert.equal(trial.profile, profile);
  assert.equal(trial.source_retired_before_recovery, true);
  const file = read(dir, "original.bin", 131072);
  assert.equal(file.length, size);
  assert(equalBytes(file, read(dir, "download.bin", 131072)));
  const a = document(dir, "a.json");
  const b = document(dir, "b.json");
  assert.equal(a.role, "A");
  assert.equal(b.role, "B");
  assert.equal(a.format, "mortalos-file-pilot-export/1");
  assert.equal(a.format, b.format);
  assert.equal(a.retired_head, b.accepted.head_hash);
  const created = material(a.created);
  assert(equalBytes(file, verifyContinuityCapsule(created.capsule_bytes).resource_bytes));
  const evidence = createReachabilityEvidence({
    created, accepted: material(b.accepted),
    recovered: { capsule_bytes: decodeBase64Url(b.recovered_capsule) },
    successors: [material(b.successor)],
    source_retired_before_recovery: trial.source_retired_before_recovery
  });
  const { expected_path_classes } = plan.profiles.find(row => row.profile === profile);
  assert.equal(a.routes.length, b.routes.length);
  const { bytes } = createWebRtcReachabilityObservation({
    plan_id: plan.plan_id, profile, attempt: 1, expected_path_classes,
    format: "mortalos-webrtc-reachability-observation/2",
    non_authority: true, claim_scope: plan.claim_scope,
    outcome: "pass", failure_code: null,
    started_at: trial.started_at, completed_at: trial.completed_at,
    connections: a.routes.map((offerer_route, i) => ({
      sequence: i + 1, offerer_route, answerer_route: b.routes[i]
    }))
  }, evidence);
  const { observation } = verifyWebRtcReachabilityObservationAgainstPlan(planBytes, bytes, evidence);
  assert.equal(observation.product_result.successor.head_hash, b.successor.head_hash);
  console.log("C PASS", profile, size, "bytes, signed 1 -> 2 -> 2 -> 3, 9 copies and receipts");
  return observation.created.organism_id;
}

const root = process.argv[2];
const trials = [["fallback", 6016, "reconnect-fallback"],
  ...[1, 6016, 131072].map(size => ["relay-" + size, size, "forced-turn"])];
assert.deepEqual(readdirSync(root).sort(), trials.map(([dir]) => dir).sort());
const ids = trials.map(([dir, size, profile]) => verify(join(root, dir), size, profile));
assert.equal(new Set(ids).size, trials.length);
console.log("R2 private network rehearsal PASS. Live campaign observations: 0.");
