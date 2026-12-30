import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  continueContinuity, createContinuity, createContinuityAuthority, handoffContinuity,
  recoverContinuity
} from "../sdk/continuity.mjs";
import { encodeBase64Url } from "../src/bytes.mjs";
import { canonicalBytes } from "../src/codec.mjs";
import { statePackageResourceRoot } from "../src/state/package.mjs";
import {
  createWebRtcReachabilityCampaign, createWebRtcReachabilityObservation,
  createWebRtcReachabilityPlan, verifyWebRtcReachabilityDeployment,
  verifyWebRtcReachabilityObservationAgainstPlan, verifyWebRtcReachabilityObservationBytes,
  verifyWebRtcReachabilityPlanBytes, webRtcReachabilityNonce
} from "../lab/transport/webrtc-reachability.mjs";
import { createReachabilityEvidence } from "../lab/transport/webrtc-replay.mjs";
import { recordAttempt, verifyCampaignDirectory } from "../scripts/verify-r2-campaign.mjs";

const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("base64url");
const file = new Uint8Array([0, 92, 1, 128, 255]);
const profiles = ["lan-direct", "nat-stun", "forced-turn", "reconnect-fallback"];
const paths = [["host"], ["srflx"], ["relay"], ["srflx", "relay"]];
const deployment = {
  source_commit: "3".repeat(40), source_tree: "4".repeat(40), asset_digest: digest("assets")
};
function planBody(bytes = file) {
  return {
    campaign_nonce: randomBytes(32).toString("base64url"),
    format: "mortalos-webrtc-reachability-plan/2",
    claim_scope: "single-operator-reachability",
    non_authority: true,
    timeout_ms: 30000,
    ice_policy_digest: digest("public policy"),
    deployment: { ...deployment },
    resource: {
      resource_bytes: bytes.length, resource_digest: digest(bytes),
      resource_root: statePackageResourceRoot(bytes)
    },
    profiles: profiles.map((profile, i) => ({
      profile, attempts: 20, expected_path_classes: [...paths[i]]
    }))
  };
}

const plan = createWebRtcReachabilityPlan(planBody());

function route(path_class) {
  return {
    format: "mortalos-webrtc-selected-route/1", non_authority: true,
    local_route_class: path_class, remote_route_class: path_class, path_class
  };
}

function metadata(campaign, i = 0, attempt = 1) {
  return {
    format: "mortalos-webrtc-reachability-observation/2", plan_id: campaign.plan_id,
    claim_scope: "single-operator-reachability", non_authority: true, profile: profiles[i],
    attempt, expected_path_classes: [...paths[i]],
    started_at: "2026-10-01T00:00:00.000Z", completed_at: "2026-10-01T00:00:12.000Z",
    outcome: "pass", failure_code: null,
    connections: paths[i].map((kind, index) => ({
      sequence: index + 1, answerer_route: route(kind), offerer_route: route(kind)
    }))
  };
}

function failure(campaign, i = 0, attempt = 1) {
  return {
    ...metadata(campaign, i, attempt), connections: [], outcome: "fail",
    failure_code: "WEBRTC_ICE_TIMEOUT", created: null, product_result: null
  };
}

// Real signed SDK artifacts. Only the path metadata in these Node tests is synthetic.
async function exercise(campaign, i = 0, attempt = 1, resourceBytes = file, options = {}) {
  const a = options.origin ?? await createContinuityAuthority();
  const b = options.recipient ?? await createContinuityAuthority();
  try {
    const nonce = webRtcReachabilityNonce(campaign.bytes, profiles[i], attempt);
    const created = await createContinuity({ authority: a, nonce, resourceBytes });
    const capsuleBytes = created.capsule_bytes;
    const request = await handoffContinuity({
      authority: b, capsuleBytes, phase: "request", nonce: options.requestNonce
    });
    const proposal = await handoffContinuity({ authority: a, capsuleBytes, phase: "propose", request });
    const accepted = await handoffContinuity({ authority: b, capsuleBytes, phase: "accept", proposal });
    a.destroy();
    const recovered = recoverContinuity({
      authority: b, copies: accepted.copies.slice(1),
      expectedHeadHash: accepted.head_hash, expectedOrganismId: accepted.organism_id
    });
    assert.deepEqual(recovered.resource_bytes, resourceBytes);
    const successor = await continueContinuity({
      authority: b, capsuleBytes: recovered.capsule_bytes,
      expectedHeadHash: recovered.head_hash, resourceBytes
    });
    const evidence = createReachabilityEvidence({
      created, accepted, recovered, successors: [successor], source_retired_before_recovery: true
    });
    const proof = JSON.parse(new TextDecoder().decode(evidence));
    const result = createWebRtcReachabilityObservation(metadata(campaign, i, attempt), evidence);
    return { ...result, proof, evidence };
  } finally {
    a.destroy();
    if (!options.recipient) b.destroy();
  }
}

test("custom SDK handoff nonce is valid but a prior B cannot sign as the next A", async () => {
  const shared = await createContinuityAuthority();
  const ledger = createWebRtcReachabilityCampaign(plan.bytes);
  try {
    const first = await exercise(plan, 0, 1, file, { recipient: shared, requestNonce: "join:pilot" });
    ledger.record(first.bytes, first.evidence);
    const second = await exercise(plan, 1, 1, file, { origin: shared });
    assert.notEqual(first.observation.created.organism_id, second.observation.created.organism_id);
    assert.throws(() => ledger.record(second.bytes, second.evidence), /reused authority/u);
    const fresh = await exercise(plan, 1, 1);
    ledger.record(fresh.bytes, fresh.evidence);
  } finally {
    shared.destroy();
  }
});

test("SDK handoff and recovery bind 1 -> 2 -> 2 -> 3 to one fresh plan slot", async () => {
  const { observation, bytes, evidence } = await exercise(plan);
  const { created, product_result: { accepted, recovered, successor } } = observation;
  assert.match(created.organism_id, /^mortalos:/u);
  assert.deepEqual([created, accepted, recovered, successor].map(x => x.sequence), ["1", "2", "2", "3"]);
  assert.equal(accepted.parent_hash, created.head_hash);
  assert.deepEqual(recovered, accepted);
  assert.equal(successor.parent_hash, accepted.head_hash);
  assert.notEqual(successor.capsule_id, recovered.capsule_id);
  assert.equal(created.resource_digest, digest(file));
  assert.equal(created.resource_root, statePackageResourceRoot(file));
  assert.notEqual(created.resource_root, created.resource_digest);
  assert.deepEqual(verifyWebRtcReachabilityObservationAgainstPlan(plan.bytes, bytes, evidence).observation,
    observation);
});

test("80 real SDK histories and synthetic routes complete four groups in any order", async () => {
  const campaign = createWebRtcReachabilityCampaign(plan.bytes);
  const mixed = createWebRtcReachabilityCampaign(plan.bytes);
  const firstFailure = createWebRtcReachabilityObservation(failure(plan));
  mixed.record(firstFailure.bytes);
  for (let i = 3; i >= 0; i--) {
    for (let attempt = 20; attempt >= 1; attempt--) {
      const { bytes, evidence } = await exercise(plan, i, attempt);
      if (i === 0 && attempt === 1) {
        assert.throws(() => campaign.finish(), /missing attempt/u);
        assert.throws(() => mixed.record(bytes, evidence), /duplicate attempt/u);
      } else {
        mixed.record(bytes, evidence);
      }
      campaign.record(bytes, evidence);
    }
  }
  const all = campaign.finish();
  assert.equal(all.outcome, "pass");
  assert.deepEqual(all.profiles.map(item => item.passed), [20, 20, 20, 20]);
  assert.equal(new Set(all.observation_ids).size, 80);
  const oneFailure = mixed.finish();
  assert.equal(oneFailure.outcome, "fail");
  assert.equal(oneFailure.observation_ids[0], firstFailure.observation_id);
  assert.deepEqual(oneFailure.failures, [
    { profile: "lan-direct", attempt: 1, failure_code: "WEBRTC_ICE_TIMEOUT" }
  ]);
  assert.notEqual(oneFailure.campaign_id, all.campaign_id);
});

function validator(name) {
  const schema = new URL("../schemas/r2-reachability-" + name + ".schema.json", import.meta.url);
  return new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(schema, "utf8")));
}

const validPlan = validator("plan");
const validObservation = validator("observation");

function reseal(observation, change) {
  const { observation_id, ...body } = structuredClone(observation);
  change(body);
  return canonicalBytes({ ...body, observation_id: digest(canonicalBytes(body)) });
}

test("schemas, canonical envelopes, deployment, profile order and resource bounds", () => {
  assert(validPlan(plan.plan));
  assert.equal(verifyWebRtcReachabilityPlanBytes(plan.bytes).plan_id, plan.plan_id);
  assert.deepEqual(verifyWebRtcReachabilityDeployment(plan.bytes, deployment), deployment);
  for (const field of Object.keys(deployment)) {
    const value = field === "asset_digest" ? digest("other") : "1".repeat(40);
    assert.throws(() => verifyWebRtcReachabilityDeployment(plan.bytes, { ...deployment, [field]: value }));
  }
  for (const mutate of [
    p => p.profiles.reverse(),
    p => p.profiles[1].attempts--,
    p => p.profiles[3].expected_path_classes.reverse(),
    p => p.resource.resource_bytes = 131073,
    p => p.resource.organism_id = digest(file),
    p => p.deployment.source_commit = "bad",
    p => p.campaign_nonce = "x".repeat(43),
    p => p.ice_servers = [],
    p => p.timeout_ms = 0
  ]) {
    const body = planBody();
    mutate(body);
    assert(!validPlan({ ...body, plan_id: plan.plan_id }));
    assert.throws(() => createWebRtcReachabilityPlan(body));
  }
  const aliased = planBody();
  aliased.resource.resource_digest = aliased.resource.resource_root;
  assert.throws(() => createWebRtcReachabilityPlan(aliased), /substitute/u);
  assert.throws(() => verifyWebRtcReachabilityPlanBytes(canonicalBytes({
    ...plan.plan, timeout_ms: 30001
  })), /mismatch/u);
  assert.throws(() => verifyWebRtcReachabilityPlanBytes(new Uint8Array([...plan.bytes, 32])));
  assert.throws(() => verifyWebRtcReachabilityPlanBytes(new Uint8Array(16385)));
});

test("pre-connection failures are retained and cannot be overwritten or mixed across plans", () => {
  const failed = createWebRtcReachabilityObservation(failure(plan));
  assert(validObservation(failed.observation));
  assert.deepEqual(verifyWebRtcReachabilityObservationAgainstPlan(plan.bytes, failed.bytes).observation,
    failed.observation);
  const ledger = createWebRtcReachabilityCampaign(plan.bytes);
  ledger.record(failed.bytes);
  assert.throws(() => ledger.record(failed.bytes), /duplicate attempt/u);
  const other = createWebRtcReachabilityPlan(planBody());
  const mixed = createWebRtcReachabilityObservation(failure(other, 1, 2));
  assert.throws(() => ledger.record(mixed.bytes), /plan mismatch/u);
  assert.throws(() => ledger.finish(), /missing attempt/u);
  const fallback = failure(plan, 3);
  fallback.expected_path_classes = ["host", "relay"];
  const altered = createWebRtcReachabilityObservation(fallback);
  assert.throws(() => ledger.record(altered.bytes), /unregistered/u);
  const failedRoute = failure(plan, 1);
  failedRoute.connections = metadata(plan).connections;
  failedRoute.failure_code = "R2_UNEXPECTED_PATH_CLASS";
  assert(validObservation(createWebRtcReachabilityObservation(failedRoute).observation));
  assert.throws(() => verifyWebRtcReachabilityObservationBytes(
    canonicalBytes({ ...failed.observation, attempt: 2 })
  ), /mismatch/u);
});

test("reject extra metadata, invalid time, untrusted accessors and misleading route classifications", () => {
  for (const change of [
    item => item.raw_candidate = "unexpected",
    item => item.failure_code = "private error details",
    item => item.product_result = {},
    item => item.attempt = 21,
    item => item.non_authority = false,
    item => item.connections[0].answerer_route.address = "unexpected",
    item => item.connections[0].offerer_route.non_authority = false,
    item => item.connections[0].sequence = 0
  ]) {
    const item = { ...failure(plan), connections: metadata(plan).connections };
    change(item);
    assert(!validObservation({ ...item, observation_id: digest("id") }));
    assert.throws(() => createWebRtcReachabilityObservation(item));
  }
  for (const change of [
    item => item.connections[0].offerer_route.local_route_class = "relay",
    item => item.started_at = "2026-02-31T00:00:00.000Z",
    item => item.completed_at = "2025-10-01T00:00:01.000Z"
  ]) {
    const item = { ...failure(plan), connections: metadata(plan).connections };
    change(item);
    assert.throws(() => createWebRtcReachabilityObservation(item));
  }
  let reads = 0;
  const item = failure(plan);
  Object.defineProperty(item, "failure_code", { get() { reads++; return "R2_INTERNAL_ERROR"; } });
  assert.throws(() => createWebRtcReachabilityObservation(item));
  assert.equal(reads, 0);
});

test("re-sealing a public summary cannot replace the signed evidence", async () => {
  const { observation, bytes, evidence } = await exercise(plan, 3);
  assert(validObservation(observation));
  assert.throws(() => verifyWebRtcReachabilityObservationAgainstPlan(plan.bytes, bytes));
  const mistagged = structuredClone(observation);
  mistagged.created.organism_id = digest(file);
  assert(!validObservation(mistagged));
  for (const change of [
    row => row.created.organism_id = digest(file),
    row => row.product_result.recovered.capsule_id = row.created.capsule_id,
    row => row.product_result.successor.parent_hash = row.created.head_hash,
    row => row.product_result.successor.sequence = "4",
    row => row.product_result.provider_duplicate_effects++,
    row => row.product_result.continuity_duplicate_effects++,
    row => row.connections.pop(),
    row => row.connections[1].answerer_route = route("host"),
    row => row.connections[0].offerer_route = route("relay"),
    row => row.completed_at = "2026-10-01T00:00:30.001Z",
    row => row.attempt++,
    row => row.product_result.successor.head_hash = digest("unrelated"),
    row => row.product_result.evidence_digest = digest("another proof")
  ]) {
    const forged = reseal(observation, change);
    assert.throws(() => verifyWebRtcReachabilityObservationAgainstPlan(plan.bytes, forged, evidence));
  }
  const other = createWebRtcReachabilityPlan(planBody());
  const retagged = reseal(observation, row => row.plan_id = other.plan_id);
  assert.throws(() => verifyWebRtcReachabilityObservationAgainstPlan(other.bytes, retagged, evidence),
    /genesis/u);
});

test("replay rejects wrong C2, unrelated signed successor, duplicate execution and altered receipts", async () => {
  const { proof } = await exercise(plan);
  const other = await exercise(plan, 0, 2);
  for (const change of [
    p => p.source_retired_before_recovery = false,
    p => p.recovered = p.created,
    p => p.successors.push(p.successors[0]),
    p => p.successors = other.proof.successors,
    p => p.provider_effects.created.push(p.provider_effects.created[0]),
    p => p.provider_effects.accepted[2] = p.provider_effects.accepted[0],
    p => p.provider_effects.successor[1].receipt.fragment_count++,
    p => p.provider_effects.accepted[0].copy = other.proof.provider_effects.accepted[0].copy,
    p => p.provider_effects.created[0].copy = "AAAA",
    p => {
      const capsule = JSON.parse(Buffer.from(p.successors[0], "base64url"));
      const head = JSON.parse(Buffer.from(capsule.records[3].envelope_base64url, "base64url"));
      head.approvals[0].signature = head.approvals[0].signature.replace(/.$/u, "!");
      capsule.records[3].envelope_base64url = encodeBase64Url(canonicalBytes(head));
      p.successors[0] = encodeBase64Url(canonicalBytes(capsule));
    }
  ]) {
    const changed = structuredClone(proof);
    change(changed);
    assert.throws(() => createWebRtcReachabilityObservation(metadata(plan), canonicalBytes(changed)));
  }
});

test("slot and file are independently bound, including a 128 KiB multi-chunk file", async () => {
  const input = new Uint8Array(131072).fill(3);
  input[0] = 1; // The SDK requires distinct 64 KiB chunks.
  const maxPlan = createWebRtcReachabilityPlan(planBody(input));
  const max = await exercise(maxPlan, 1, 20, input);
  assert(validObservation(max.observation));
  verifyWebRtcReachabilityObservationAgainstPlan(maxPlan.bytes, max.bytes, max.evidence);
  const wrongFile = await exercise(plan, 0, 4, new Uint8Array([3]));
  assert.throws(() => verifyWebRtcReachabilityObservationAgainstPlan(
    plan.bytes, wrongFile.bytes, wrongFile.evidence
  ), /planned resource mismatch/u);
});

test("offline replay rejects interrupted, overwritten, missing and extra on-disk slots", async t => {
  const root = mkdtempSync(join(tmpdir(), "r2-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "plan.json"), plan.bytes);
  const attempts = join(root, "attempts");
  mkdirSync(attempts);
  const replay = () => verifyCampaignDirectory(root, plan.plan_id);
  const failed = createWebRtcReachabilityObservation(failure(plan));
  assert.throws(() => recordAttempt(root, digest("wrong plan"), failed.bytes), /preregistered/u);
  const pass = await exercise(plan, 3, 20);
  recordAttempt(root, plan.plan_id, pass.bytes, pass.evidence);
  for (let i = 0; i < 4; i++) {
    for (let attempt = 1; attempt <= 20; attempt++) {
      if (i === 3 && attempt === 20) continue;
      if (i === 3 && attempt === 19) assert.throws(replay, /80 registered slots/u);
      const { bytes } = createWebRtcReachabilityObservation(failure(plan, i, attempt));
      recordAttempt(root, plan.plan_id, bytes);
    }
  }
  assert.throws(() => recordAttempt(root, plan.plan_id, failed.bytes), { code: "EEXIST" });
  const report = replay();
  assert.equal(report.outcome, "fail");
  assert.equal(report.failures.length, 79);
  assert.equal(report.profiles[3].passed, 1);
  const path = join(attempts, "lan-direct-1", "observation.json");
  writeFileSync(path, reseal(failed.observation, row => row.failure_code = "R2_INTERNAL_ERROR"));
  assert.throws(replay, /replaced/u);
  writeFileSync(path, createWebRtcReachabilityObservation(failure(plan, 0, 2)).bytes);
  assert.throws(replay, /slot mismatch/u);
  rmSync(path);
  assert.throws(replay, /slot contents/u);
  mkdirSync(join(attempts, "retry"));
  assert.throws(replay, /80 registered slots/u);
});

test("structural verification uses captured operations under hostile mutation", () => {
  const row = createWebRtcReachabilityObservation(failure(plan));
  const methods = [
    [Array, "isArray"], [Array.prototype, "every"], [Array.prototype, "find"],
    [Date, "parse"], [Date.prototype, "toISOString"], [Object, "freeze"], [Object, "keys"]
  ].map(([target, key]) => [target, key, target[key]]);
  let result;
  try {
    for (const [target, key] of methods) {
      target[key] = () => { throw new Error("unexpected ambient operation: " + key); };
    }
    result = verifyWebRtcReachabilityObservationAgainstPlan(plan.bytes, row.bytes);
  } finally {
    for (const [target, key, method] of methods) target[key] = method;
  }
  assert.equal(result.observation_id, row.observation_id);
});
