import { sha256 } from "@noble/hashes/sha2.js";
import {
  canonicalBytes,
  isCanonical,
  parseJsonBytes,
  snapshotBytes
} from "../../src/codec.mjs";
import { encodeBase64Url, equalBytes } from "../../src/bytes.mjs";
import {
  arrayIncludes,
  arrayPush,
  createMap,
  createSet,
  mapGet,
  mapHas,
  mapSet,
  setAdd,
  setHas,
  typedArraySubarray,
  arrayMap,
  arraySlice,
  arraySort,
  callFunction,
  freeze,
  isArray,
  numberIsFinite,
  numberIsSafeInteger,
  objectKeys,
  regexpTest
} from "../../src/primordials.mjs";

import { replayReachabilityEvidence } from "./webrtc-replay.mjs";

export const WEBRTC_REACHABILITY_OBSERVATION_FORMAT =
  "mortalos-webrtc-reachability-observation/2";
export const WEBRTC_REACHABILITY_PLAN_FORMAT =
  "mortalos-webrtc-reachability-plan/2";
export const WEBRTC_REACHABILITY_CLAIM_SCOPE = "single-operator-reachability";
export const WEBRTC_REACHABILITY_LIMITS = freeze({
  attempts_per_profile: 20,
  plan_bytes: 16_384,
  timeout_ms: 600_000,
  observation_bytes: 16_384,
  resource_bytes: 131_072
});
export const WEBRTC_REACHABILITY_PROFILES = freeze([
  "lan-direct",
  "nat-stun",
  "forced-turn",
  "reconnect-fallback"
]);
export const WEBRTC_REACHABILITY_FAILURE_CODES = freeze([
  "WEBRTC_CONNECTION_CLOSED",
  "WEBRTC_ICE_TIMEOUT",
  "WEBRTC_OPEN_TIMEOUT",
  "WEBRTC_ROUTE_AMBIGUOUS",
  "WEBRTC_ROUTE_LIMIT",
  "WEBRTC_ROUTE_UNAVAILABLE",
  "R2_BELOW_QUORUM_ACCEPTED",
  "R2_CORRUPT_COPY_ACCEPTED",
  "R2_DUPLICATE_EFFECT",
  "R2_INTERNAL_ERROR",
  "R2_ATTEMPT_TIMEOUT",
  "R2_LINEAGE_MISMATCH",
  "R2_RESOURCE_MISMATCH",
  "R2_UNEXPECTED_PATH_CLASS"
]);

const COMMIT = /^[0-9a-f]{40}$/u;
const TAIL = "[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]";
const DIGEST = new RegExp("^sha256:" + TAIL + "$", "u");
const ORGANISM = new RegExp("^mortalos:" + TAIL + "$", "u");
const NONCE = new RegExp("^" + TAIL + "$", "u");
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const PATH_CLASSES = freeze(["host", "srflx", "relay"]);
const SELECTED_ROUTE_FORMAT = "mortalos-webrtc-selected-route/1";
const dateConstructor = Date;
const dateParseIntrinsic = Date.parse;
const dateToISOStringIntrinsic = Date.prototype.toISOString;

function fail(message) {
  throw new TypeError(`WEBRTC_REACHABILITY: ${message}`);
}

function exactKeys(value, expected, label) {
  if (!value || typeof value !== "object" || isArray(value)) {
    fail(`${label} must be an object`);
  }
  const actual = objectKeys(value);
  const wanted = arraySlice(expected, 0);
  arraySort(actual);
  arraySort(wanted);
  if (actual.length !== wanted.length) fail(`${label} has unknown or missing fields`);
  for (let index = 0; index < actual.length; index += 1) {
    if (actual[index] !== wanted[index]) fail(`${label} has unknown or missing fields`);
  }
}

function openedJson(value, label, maximum) {
  let bytes;
  try {
    bytes = canonicalBytes(value);
  } catch {
    fail(`${label} must be owned canonical JSON data`);
  }
  if (bytes.byteLength > maximum) {
    fail(`${label} exceeds the byte limit`);
  }
  return parseJsonBytes(bytes, {
    maxBytes: maximum,
    maxDepth: 8
  });
}

function boundedString(value, pattern, label) {
  if (typeof value !== "string" || !regexpTest(pattern, value)) fail(`${label} is invalid`);
  return value;
}

function pathClass(value, label) {
  if (!arrayIncludes(PATH_CLASSES, value)) fail(`${label} is invalid`);
  return value;
}

function normalizeExpectedPathClasses(source, profile, label) {
  if (!isArray(source)) fail(`${label} must be an array`);
  const expectedCount = profile === "reconnect-fallback" ? 2 : 1;
  if (source.length !== expectedCount) fail(`${label} count does not match profile`);
  const classes = freeze(arrayMap(source, (value, index) =>
    pathClass(value, `${label}[${index}]`)));
  if (profile === "lan-direct" && classes[0] !== "host") {
    fail(`${label} must pre-register host for lan-direct`);
  }
  if (profile === "nat-stun" && classes[0] !== "srflx") {
    fail(`${label} must pre-register srflx for nat-stun`);
  }
  if (profile === "forced-turn" && classes[0] !== "relay") {
    fail(`${label} must pre-register relay for forced-turn`);
  }
  if (
    profile === "reconnect-fallback" &&
    (classes[0] === "relay" || classes[1] !== "relay")
  ) fail(`${label} must pre-register a direct-or-STUN to relay fallback`);
  return classes;
}

function digest(value, label) {
  return boundedString(value, DIGEST, label);
}

function positive(value, ceiling, label) {
  if (!numberIsSafeInteger(value) || value < 1 || value > ceiling) fail(`${label} out of range`);
  return value;
}

function resource(source) {
  exactKeys(source, ["resource_bytes", "resource_digest", "resource_root"], "resource");
  const { resource_bytes, resource_digest, resource_root } = source;
  positive(resource_bytes, WEBRTC_REACHABILITY_LIMITS.resource_bytes, "resource_bytes");
  digest(resource_digest, "resource_digest");
  digest(resource_root, "resource_root");
  if (resource_digest === resource_root) fail("raw digest cannot substitute for resource_root");
  return freeze({ resource_bytes, resource_digest, resource_root });
}

function deployment(source) {
  exactKeys(source, ["source_commit", "source_tree", "asset_digest"], "deployment");
  return freeze({
    source_commit: boundedString(source.source_commit, COMMIT, "source_commit"),
    source_tree: boundedString(source.source_tree, COMMIT, "source_tree"),
    asset_digest: digest(source.asset_digest, "asset_digest")
  });
}

function planProfile(source, expectedProfile, index) {
  const label = `profiles[${index}]`;
  exactKeys(source, ["attempts", "expected_path_classes", "profile"], label);
  if (source.profile !== expectedProfile) fail(`${label}.profile is not in canonical order`);
  if (source.attempts !== WEBRTC_REACHABILITY_LIMITS.attempts_per_profile) {
    fail(`${label}.attempts must cover the complete pilot`);
  }
  return freeze({
    attempts: WEBRTC_REACHABILITY_LIMITS.attempts_per_profile,
    expected_path_classes: normalizeExpectedPathClasses(
      source.expected_path_classes,
      source.profile,
      `${label}.expected_path_classes`
    ),
    profile: source.profile
  });
}

function planBody(source) {
  exactKeys(source, [
    "campaign_nonce",
    "claim_scope",
    "format",
    "non_authority",
    "profiles",
    "timeout_ms",
    "ice_policy_digest",
    "deployment",
    "resource"
  ], "plan body");
  if (
    source.format !== WEBRTC_REACHABILITY_PLAN_FORMAT ||
    source.claim_scope !== WEBRTC_REACHABILITY_CLAIM_SCOPE ||
    source.non_authority !== true
  ) fail("plan authority boundary is invalid");
  if (
    !isArray(source.profiles) ||
    source.profiles.length !== WEBRTC_REACHABILITY_PROFILES.length
  ) fail("plan must contain every reachability profile exactly once");
  const profiles = freeze(arrayMap(source.profiles, (value, index) =>
    planProfile(value, WEBRTC_REACHABILITY_PROFILES[index], index)));
  return freeze({
    campaign_nonce: boundedString(source.campaign_nonce, NONCE, "campaign_nonce"),
    claim_scope: WEBRTC_REACHABILITY_CLAIM_SCOPE,
    format: WEBRTC_REACHABILITY_PLAN_FORMAT,
    non_authority: true,
    profiles,
    timeout_ms: positive(source.timeout_ms, WEBRTC_REACHABILITY_LIMITS.timeout_ms, "timeout_ms"),
    ice_policy_digest: digest(source.ice_policy_digest, "ice_policy_digest"),
    deployment: deployment(source.deployment),
    resource: resource(source.resource)
  });
}

function contentId(body) {
  return `sha256:${encodeBase64Url(sha256(canonicalBytes(body)))}`;
}

function seal(body, field, limit) {
  const id = contentId(body);
  const value = freeze({ [field]: id, ...body });
  const bytes = canonicalBytes(value);
  if (bytes.byteLength > limit) fail(`${field} exceeds the byte limit`);
  return { bytes, value, id };
}

function verify(bytes, field, limit, normalize) {
  const owned = snapshotBytes(bytes, limit);
  const value = parseJsonBytes(owned, { maxBytes: limit, maxDepth: 8 });
  if (!isCanonical(owned, value)) fail(`${field} bytes are not canonical`);
  const { [field]: id, ...body } = value;
  const result = seal(normalize(body), field, limit);
  if (id !== result.id || !equalBytes(result.bytes, owned)) fail(`${field} mismatch`);
  return result.value;
}

export function createWebRtcReachabilityPlan(source) {
  const limit = WEBRTC_REACHABILITY_LIMITS.plan_bytes;
  const body = planBody(openedJson(source, "plan body", limit));
  const { bytes, value: plan, id: plan_id } = seal(body, "plan_id", limit);
  return freeze({ bytes, plan, plan_id });
}

export function verifyWebRtcReachabilityPlanBytes(bytes) {
  const plan = verify(bytes, "plan_id", WEBRTC_REACHABILITY_LIMITS.plan_bytes, planBody);
  return freeze({ plan, plan_id: plan.plan_id });
}

function same(left, right) {
  return equalBytes(canonicalBytes(left), canonicalBytes(right));
}

export function verifyWebRtcReachabilityDeployment(planBytes, observed) {
  const { plan } = verifyWebRtcReachabilityPlanBytes(planBytes);
  const actual = deployment(openedJson(observed, "deployment", 1024));
  if (!same(actual, plan.deployment)) fail("deployment mismatch");
  return actual;
}

function slotNonce(plan_id, profile, attempt) {
  if (!arrayIncludes(WEBRTC_REACHABILITY_PROFILES, profile)) fail("profile is invalid");
  positive(attempt, WEBRTC_REACHABILITY_LIMITS.attempts_per_profile, "attempt");
  // Genesis uses a 16-byte nonce. The campaign nonce is already in plan_id.
  const binding = canonicalBytes({ format: "mortalos-r2-slot/1", plan_id, profile, attempt });
  return "nonce:" + encodeBase64Url(typedArraySubarray(sha256(binding), 0, 16));
}

export function webRtcReachabilityNonce(planBytes, profile, attempt) {
  return slotNonce(verifyWebRtcReachabilityPlanBytes(planBytes).plan_id, profile, attempt);
}

function route(source, label) {
  exactKeys(
    source,
    ["format", "local_route_class", "non_authority", "path_class", "remote_route_class"],
    label
  );
  if (source.format !== SELECTED_ROUTE_FORMAT || source.non_authority !== true) {
    fail(`${label} is not bounded non-authoritative route evidence`);
  }
  const localRouteClass = pathClass(source.local_route_class, `${label}.local_route_class`);
  const remoteRouteClass = pathClass(source.remote_route_class, `${label}.remote_route_class`);
  const expectedPathClass = localRouteClass === "relay" || remoteRouteClass === "relay"
    ? "relay"
    : localRouteClass === "srflx" || remoteRouteClass === "srflx"
      ? "srflx"
      : "host";
  if (source.path_class !== expectedPathClass) fail(`${label}.path_class is inconsistent`);
  return freeze({
    format: SELECTED_ROUTE_FORMAT,
    local_route_class: localRouteClass,
    non_authority: true,
    path_class: expectedPathClass,
    remote_route_class: remoteRouteClass
  });
}

function connection(source, expectedSequence) {
  const label = `connections[${expectedSequence - 1}]`;
  exactKeys(source, ["answerer_route", "offerer_route", "sequence"], label);
  if (source.sequence !== expectedSequence) fail(`${label}.sequence is not consecutive`);
  return freeze({
    answerer_route: route(source.answerer_route, `${label}.answerer_route`),
    offerer_route: route(source.offerer_route, `${label}.offerer_route`),
    sequence: expectedSequence
  });
}

function instant(value, label) {
  boundedString(value, ISO_INSTANT, label);
  const parsed = callFunction(dateParseIntrinsic, dateConstructor, [value]);
  if (
    !numberIsFinite(parsed) ||
    callFunction(dateToISOStringIntrinsic, new dateConstructor(parsed), []) !== value
  ) fail(`${label} is invalid`);
  return value;
}


function checkpoint(source, sequence) {
  exactKeys(source, [
    "organism_id", "sequence", "head_hash", "parent_hash", "state_root", "capsule_id",
    "resource_bytes", "resource_digest", "resource_root"
  ], "checkpoint");
  if (source.sequence !== sequence) fail("wrong checkpoint sequence");
  return freeze({
    organism_id: boundedString(source.organism_id, ORGANISM, "organism_id"),
    sequence,
    head_hash: digest(source.head_hash, "head_hash"),
    parent_hash: digest(source.parent_hash, "parent_hash"),
    state_root: digest(source.state_root, "state_root"),
    capsule_id: digest(source.capsule_id, "capsule_id"),
    ...resource(fileOf(source))
  });
}

function fileOf({ resource_bytes, resource_digest, resource_root }) {
  return { resource_bytes, resource_digest, resource_root };
}

function productResult(source, created) {
  exactKeys(source, [
    "accepted", "recovered", "successor", "evidence_digest", "source_retired_before_recovery",
    "below_quorum_failed_closed", "corrupt_copy_rejected", "provider_duplicate_effects",
    "continuity_duplicate_effects"
  ], "product_result");
  const accepted = checkpoint(source.accepted, "2");
  const recovered = checkpoint(source.recovered, "2");
  const successor = checkpoint(source.successor, "3");
  if (
    !created || !same(accepted, recovered) ||
    created.organism_id !== accepted.organism_id || created.organism_id !== successor.organism_id ||
    !same(fileOf(created), fileOf(accepted)) || !same(fileOf(created), fileOf(successor)) ||
    accepted.parent_hash !== created.head_hash || successor.parent_hash !== accepted.head_hash ||
    created.state_root !== accepted.state_root || accepted.state_root === successor.state_root ||
    created.head_hash === accepted.head_hash || accepted.head_hash === successor.head_hash ||
    created.head_hash === successor.head_hash || created.capsule_id === accepted.capsule_id ||
    accepted.capsule_id === successor.capsule_id || created.capsule_id === successor.capsule_id
  ) fail("inconsistent continuity checkpoints");
  if (
    source.source_retired_before_recovery !== true || source.below_quorum_failed_closed !== true ||
    source.corrupt_copy_rejected !== true || source.provider_duplicate_effects !== 0 ||
    source.continuity_duplicate_effects !== 0
  ) fail("incomplete product controls");
  return freeze({
    ...source, accepted, recovered, successor,
    evidence_digest: digest(source.evidence_digest, "evidence_digest")
  });
}

function observationBody(source) {
  exactKeys(source, [
    "format", "claim_scope", "non_authority", "plan_id", "profile", "attempt",
    "expected_path_classes", "started_at", "completed_at", "connections", "outcome",
    "failure_code", "created", "product_result"
  ], "observation");
  if (
    source.format !== WEBRTC_REACHABILITY_OBSERVATION_FORMAT ||
    source.claim_scope !== WEBRTC_REACHABILITY_CLAIM_SCOPE || source.non_authority !== true
  ) fail("observation authority boundary is invalid");
  digest(source.plan_id, "plan_id");
  if (!arrayIncludes(WEBRTC_REACHABILITY_PROFILES, source.profile)) fail("profile is invalid");
  positive(source.attempt, WEBRTC_REACHABILITY_LIMITS.attempts_per_profile, "attempt");
  const expected = normalizeExpectedPathClasses(
    source.expected_path_classes, source.profile, "expected_path_classes"
  );
  if (instant(source.started_at, "started_at") > instant(source.completed_at, "completed_at")) {
    fail("time order is invalid");
  }
  if (!isArray(source.connections) || source.connections.length > expected.length) {
    fail("invalid connection count");
  }
  const connections = freeze(arrayMap(source.connections, (entry, i) => connection(entry, i + 1)));
  const created = source.created === null ? null : checkpoint(source.created, "1");
  if (source.outcome === "pass") {
    if (source.failure_code !== null || connections.length !== expected.length) {
      fail("pass requires all planned connections and no failure code");
    }
    for (let i = 0; i < connections.length; i++) {
      const { offerer_route, answerer_route } = connections[i];
      if (offerer_route.path_class !== expected[i] || answerer_route.path_class !== expected[i]) {
        fail("unexpected selected route");
      }
    }
    const product_result = productResult(source.product_result, created);
    return freeze({ ...source, expected_path_classes: expected, connections, created, product_result });
  }
  if (
    source.outcome !== "fail" || !arrayIncludes(WEBRTC_REACHABILITY_FAILURE_CODES, source.failure_code) ||
    source.product_result !== null
  ) fail("invalid failure observation");
  return freeze({ ...source, expected_path_classes: expected, connections, created });
}

// A successful observation is always built from replay, never from supplied counters.
export function createWebRtcReachabilityObservation(source, evidenceBytes) {
  const limit = WEBRTC_REACHABILITY_LIMITS.observation_bytes;
  const input = openedJson(source, "observation", limit);
  if (input.outcome === "pass") {
    if ("created" in input || "product_result" in input) fail("pass requires private evidence");
    const proof = replayReachabilityEvidence(
      evidenceBytes, slotNonce(input.plan_id, input.profile, input.attempt)
    );
    input.created = proof.created;
    input.product_result = proof.product_result;
  } else if (evidenceBytes !== undefined) fail("unexpected success evidence");
  const { bytes, value: observation, id: observation_id } =
    seal(observationBody(input), "observation_id", limit);
  return freeze({ bytes, observation, observation_id });
}

// Public syntax and consistency only. Campaign acceptance also requires the private evidence.
export function verifyWebRtcReachabilityObservationBytes(bytes) {
  const observation = verify(
    bytes, "observation_id", WEBRTC_REACHABILITY_LIMITS.observation_bytes, observationBody
  );
  return freeze({ observation, observation_id: observation.observation_id });
}

function matchPlan(plan, observation, evidenceBytes) {
  const { profile, attempt, created, product_result, plan_id } = observation;
  if (plan_id !== plan.plan_id) fail("plan mismatch");
  for (let i = 0; i < plan.profiles.length; i++) {
    const item = plan.profiles[i];
    if (item.profile === profile &&
        !same(item.expected_path_classes, observation.expected_path_classes)) {
      fail("unregistered path classes");
    }
  }
  if (created && !same(fileOf(created), plan.resource)) fail("planned resource mismatch");
  if (observation.outcome === "fail") {
    if (evidenceBytes !== undefined) fail("unexpected success evidence");
    return [];
  }
  const elapsed = callFunction(dateParseIntrinsic, dateConstructor, [observation.completed_at]) -
    callFunction(dateParseIntrinsic, dateConstructor, [observation.started_at]);
  if (elapsed > plan.timeout_ms) fail("attempt exceeds timeout");
  const { authority_ids, ...proof } = replayReachabilityEvidence(
    evidenceBytes, slotNonce(plan_id, profile, attempt)
  );
  if (!same(proof, { created, product_result })) fail("signed evidence mismatch");
  return authority_ids;
}

export function verifyWebRtcReachabilityObservationAgainstPlan(planBytes, observationBytes, evidenceBytes) {
  const { plan } = verifyWebRtcReachabilityPlanBytes(planBytes);
  const result = verifyWebRtcReachabilityObservationBytes(observationBytes);
  matchPlan(plan, result.observation, evidenceBytes);
  return result;
}

export function createWebRtcReachabilityCampaign(planBytes) {
  const { plan } = verifyWebRtcReachabilityPlanBytes(planBytes);
  const slots = createMap();
  const organisms = createSet();
  const authorities = createSet();
  function record(observationBytes, evidenceBytes) {
    const { observation } = verifyWebRtcReachabilityObservationBytes(observationBytes);
    const key = observation.profile + "/" + observation.attempt;
    if (mapHas(slots, key)) fail("duplicate attempt");
    const ids = matchPlan(plan, observation, evidenceBytes);
    for (let i = 0; i < ids.length; i++) {
      if (setHas(authorities, ids[i])) fail("reused authority across attempts");
    }
    if (observation.created) {
      const id = observation.created.organism_id;
      if (setHas(organisms, id)) fail("reused organism");
      setAdd(organisms, id);
    }
    for (let i = 0; i < ids.length; i++) setAdd(authorities, ids[i]);
    mapSet(slots, key, observation);
    return observation.observation_id;
  }
  function finish() {
    const failures = [];
    const observation_ids = [];
    const profiles = arrayMap(plan.profiles, ({ profile, attempts }) => {
      let passed = 0;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const slot = mapGet(slots, profile + "/" + attempt);
        if (!slot) fail("missing attempt " + profile + "/" + attempt);
        arrayPush(observation_ids, slot.observation_id);
        if (slot.outcome === "pass") passed++;
        else arrayPush(failures, freeze({ profile, attempt, failure_code: slot.failure_code }));
      }
      return freeze({ profile, attempts, passed });
    });
    return freeze({
      format: "mortalos-r2-campaign-result/1",
      claim_scope: plan.claim_scope,
      non_authority: true,
      plan_id: plan.plan_id,
      outcome: failures.length ? "fail" : "pass",
      profiles: freeze(profiles),
      failures: freeze(failures),
      observation_ids: freeze(observation_ids),
      campaign_id: contentId({ plan_id: plan.plan_id, observation_ids })
    });
  }
  return freeze({ record, finish });
}
