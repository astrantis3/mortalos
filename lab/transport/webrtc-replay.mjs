// Private replay input contains the file. Only derived summaries belong in observations.
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBase64Url, encodeBase64Url, equalBytes } from "../../src/bytes.mjs";
import { canonicalBytes, isCanonical, parseJsonBytes, snapshotBytes } from "../../src/codec.mjs";
import { verifyContinuityCapsule } from "../../src/capsule.mjs";
import { recoverContinuityCopyQuorum, verifyContinuityCopy } from "../../src/custody.mjs";
import { freeze, isArray, objectKeys, realmIntrinsicsIntact } from "../../src/primordials.mjs";
import { statePackageResourceRoot } from "../../src/state/package.mjs";
import { RELAY_LIMITS } from "../../src/transport/protocol.mjs";

export const REACHABILITY_EVIDENCE_BYTES = 6 * 1024 * 1024;
export const REACHABILITY_EVIDENCE_FORMAT = "mortalos-r2-sdk-evidence/1";

function requireEvidence(condition, label) {
  if (!condition) throw new TypeError("R2_EVIDENCE: " + label);
}

function decode(value) {
  const bytes = decodeBase64Url(value);
  requireEvidence(bytes && encodeBase64Url(bytes) === value, "noncanonical artifact");
  return bytes;
}

function same(a, b) {
  return equalBytes(canonicalBytes(a), canonicalBytes(b));
}

function rawDigest(bytes) {
  return "sha256:" + encodeBase64Url(sha256(bytes));
}

function openCapsule(encoded, sequence, previous) {
  const bytes = decode(encoded);
  const verified = verifyContinuityCapsule(bytes);
  const { records, state } = parseJsonBytes(bytes, { maxBytes: REACHABILITY_EVIDENCE_BYTES });
  requireEvidence(records.length === sequence + 1, "unexpected history length");
  if (previous) {
    requireEvidence(equalBytes(previous.file, verified.resource_bytes), "file changed");
    for (let i = 0; i < previous.records.length; i++) {
      requireEvidence(same(records[i], previous.records[i]), "history prefix mismatch");
    }
  }
  const head = parseJsonBytes(decode(records[sequence].envelope_base64url));
  const { body } = head;
  requireEvidence(body.sequence === String(sequence), "wrong sequence");
  requireEvidence(body.next_custodians.length === 1, "expected a single custodian");
  const summary = freeze({
    organism_id: verified.organism_id,
    sequence: body.sequence,
    head_hash: verified.head_hash,
    parent_hash: body.parent_hash,
    state_root: verified.state_root,
    capsule_id: verified.capsule_id,
    resource_root: statePackageResourceRoot(verified.resource_bytes),
    resource_digest: rawDigest(verified.resource_bytes),
    resource_bytes: verified.resource_bytes.length
  });
  return {
    bytes, records, head, summary, chunks: state.chunks, file: verified.resource_bytes,
    owner: body.next_custodians[0].key_id
  };
}

function checkHandoff(created, accepted, successor, expectedNonce) {
  const genesis = parseJsonBytes(decode(created.records[0].envelope_base64url)).body;
  requireEvidence(genesis.nonce === expectedNonce, "genesis not bound to plan and attempt");
  const a = created.owner;
  const b = accepted.owner;
  const handoff = parseJsonBytes(decode(accepted.records[2].event_payload_base64url));
  // The kernel already checked the signatures, payload hashes and quorum.
  requireEvidence(
    genesis.initial_custodians.length === 1 && genesis.initial_custodians[0].key_id === a &&
    created.head.body.event.kind === "state-transition" && a !== b &&
    accepted.head.body.event.kind === "membership-change" &&
    accepted.head.acceptances.length === 1 && accepted.head.acceptances[0].key_id === b &&
    handoff.format === "mortalos-custody-handoff/1" &&
    objectKeys(handoff).length === 4 && handoff.from_key_id === a && handoff.to_key_id === b &&
    typeof handoff.request_nonce === "string" && handoff.request_nonce.length <= 96 &&
    handoff.request_nonce.startsWith("join:") &&
    successor.head.body.event.kind === "state-transition" && successor.owner === b &&
    successor.head.approvals.length === 1 && successor.head.approvals[0].key_id === b,
    "expected A creation, A to B handoff and B transition"
  );
}

// Collector for local SDK results. The verifier below trusts only the serialized bytes.
export function createReachabilityEvidence({
  created, accepted, recovered, successors, source_retired_before_recovery
}) {
  requireEvidence(isArray(successors) && successors.length === 1, "expected one successor");
  const [successor] = successors;
  function effects(result) {
    requireEvidence(result.copies.length === 3 && result.provider_receipts.length === 3,
      "expected three copies and receipts per commit");
    return result.copies.map((copy, index) => ({
      copy: encodeBase64Url(copy), receipt: result.provider_receipts[index]
    }));
  }
  const bytes = canonicalBytes({
    format: REACHABILITY_EVIDENCE_FORMAT,
    created: encodeBase64Url(created.capsule_bytes),
    accepted: encodeBase64Url(accepted.capsule_bytes),
    recovered: encodeBase64Url(recovered.capsule_bytes),
    successors: [encodeBase64Url(successor.capsule_bytes)],
    provider_effects: {
      created: effects(created), accepted: effects(accepted), successor: effects(successor)
    },
    source_retired_before_recovery
  });
  requireEvidence(bytes.length <= REACHABILITY_EVIDENCE_BYTES, "oversized evidence");
  return bytes;
}

function verifyProviders(effects, checkpoint) {
  requireEvidence(isArray(effects) && effects.length === 3, "expected three provider effects");
  let fragments = 0;
  for (const chunk of checkpoint.chunks) {
    fragments += Math.ceil(decode(chunk.bytes_base64url).length / RELAY_LIMITS.data_fragment_bytes);
  }
  return effects.map((effect, index) => {
    const copy = decode(effect.copy);
    const verified = verifyContinuityCopy(copy);
    const provider = index + 1;
    requireEvidence(
      objectKeys(effect).length === 2 &&
      equalBytes(verified.capsule_bytes, checkpoint.bytes) &&
      verified.provider_id === "logical-provider-" + provider &&
      verified.copy_id === "copy-" + provider &&
      same(effect.receipt, {
        chunk_count: checkpoint.chunks.length,
        copy_id: verified.copy_id,
        fragment_count: fragments,
        provider,
        provider_id: verified.provider_id,
        transport: "relay-fragment-data-plane"
      }), "provider receipt or copy mismatch"
    );
    return copy;
  });
}

function replayRecovery(copies, accepted) {
  // Damage a private snapshot. Require exactly two accepted copies, then remove one.
  copies[0][0] ^= 1;
  const recovered = recoverContinuityCopyQuorum({ copies, quorum: 2 });
  requireEvidence(
    recovered.rejected.length === 1 && recovered.valid_copies === 2 &&
    equalBytes(recovered.capsule_bytes, accepted.bytes), "corrupt copy accepted"
  );
  try {
    recoverContinuityCopyQuorum({ copies: copies.slice(0, 2), quorum: 2 });
  } catch (error) {
    if (error.code === "E_CUSTODY_QUORUM_UNAVAILABLE") return;
    throw error;
  }
  requireEvidence(false, "below quorum accepted");
}

export function replayReachabilityEvidence(source, expectedNonce) {
  requireEvidence(realmIntrinsicsIntact(), "runtime integrity");
  const bytes = snapshotBytes(source, REACHABILITY_EVIDENCE_BYTES);
  const proof = parseJsonBytes(bytes, { maxBytes: REACHABILITY_EVIDENCE_BYTES, maxDepth: 6 });
  requireEvidence(
    isCanonical(bytes, proof) && objectKeys(proof).length === 7 &&
    proof.format === REACHABILITY_EVIDENCE_FORMAT &&
    proof.source_retired_before_recovery === true &&
    isArray(proof.successors) && proof.successors.length === 1,
    "invalid evidence or successor count"
  );
  const created = openCapsule(proof.created, 1);
  const accepted = openCapsule(proof.accepted, 2, created);
  requireEvidence(proof.recovered === proof.accepted, "recovery must reproduce accepted C2");
  const successor = openCapsule(proof.successors[0], 3, accepted);
  checkHandoff(created, accepted, successor, expectedNonce);
  const effects = proof.provider_effects;
  requireEvidence(objectKeys(effects).length === 3, "expected three provider batches");
  verifyProviders(effects.created, created);
  verifyProviders(effects.successor, successor);
  replayRecovery(verifyProviders(effects.accepted, accepted), accepted);
  return freeze({
    authority_ids: freeze([created.owner, accepted.owner]),
    created: created.summary,
    product_result: freeze({
      accepted: accepted.summary,
      recovered: accepted.summary,
      successor: successor.summary,
      evidence_digest: rawDigest(bytes),
      source_retired_before_recovery: true,
      below_quorum_failed_closed: true,
      corrupt_copy_rejected: true,
      provider_duplicate_effects: 0,
      continuity_duplicate_effects: 0
    })
  });
}
