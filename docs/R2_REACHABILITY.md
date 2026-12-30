# R2 reachability measurement contract

This is the R2-A measurement contract for a single operator. The
[implementation plan](IMPLEMENTATION_PLAN.md) governs promotion. A local
Chromium sample and a campaign of SDK fixtures do not qualify as a live R2-B
pilot, independent custody, or S7 evidence.

## Before the first attempt

Use a clean checkout of the deployed revision. Keep the campaign directory
outside the checkout with access restricted to the operator and verifier.
Create an empty `attempts/` subdirectory. Store `plan.json` using the exact
bytes from `createWebRtcReachabilityPlan(body)` in
[webrtc-reachability.mjs](../lab/transport/webrtc-reachability.mjs).
All JSON artifacts use the repository canonical encoding, without a final
newline. Limits are 16 KiB each for a plan and an observation, and 6 MiB for
a private evidence file.

The [plan schema](../schemas/r2-reachability-plan.schema.json) fixes a fresh
random 32-byte base64url campaign nonce, Git commit and tree, deployed Lab
asset digest, public ICE policy digest, timeout in milliseconds, file and
matrix. Hash the public configuration policy without including secrets.
Keep credentials, host identities, network conditions and raw ICE data out
of the public records. Record a policy or credential rotation under a fresh
plan. The resource is 1–131072 bytes and must be accepted by the current SDK,
which rejects repeated identical chunks. Compute both SHA-256 over the raw
bytes and the domain-separated `statePackageResourceRoot(bytes)`. Git IDs
are lowercase hex. Hashes use `sha256:` with unpadded base64url.

| Profile | Attempts | Required path at both ends of each connection |
| --- | ---: | --- |
| lan-direct | 1–20 | host |
| nat-stun | 1–20 | srflx |
| forced-turn | 1–20 | relay |
| reconnect-fallback | 1–20 | preselect host or srflx, then relay |

Publish or independently retain the resulting `plan_id` before measuring.
Run the deployment comparison with the canonical HTTPS root set in
`MORTALOS_LAB_URL`. It compares checkout commit and tree, builds the local Lab,
checks headers and every deployed asset, then matches the manifest digest to
the plan. A later deployment check cannot establish what was live earlier.
Retain the result with the external campaign log.

```sh
node scripts/verify-r2-campaign.mjs deployment DIR PLAN_ID
```

## Capture one attempt

1. Use `webRtcReachabilityNonce(planBytes, profile, attempt)` as the SDK
   `createContinuity` nonce. It binds the genesis signature to the first
   16 bytes of SHA-256 over canonical `{ format: "mortalos-r2-slot/1",
   plan_id, profile, attempt }`. Use fresh A and B authorities per attempt.
   The aggregator rejects recurring keys across all replayed successes,
   including when the roles change. Failure rows do not prove key usage.
   The separate SDK handoff request accepts the default random nonce or
   a custom string starting with `join:` of at most 96 characters total.
2. Sample `await transport.selectedRoute()` on **both** open DataChannels.
   Save only its five fields. A selected relay takes precedence, then
   reflexive candidates (including prflx), then host. A selected pair
   alone cannot prove the physical network topology. The fallback slot
   uses two consecutive connections with the same history.
3. Capture A's SDK creation, B's accepted handoff, B's recovery after A
   retires and B's single successor. Save all SDK results locally until
   evidence is serialized. Never include authority objects or keys.
4. Build an observation using the [observation schema](../schemas/r2-reachability-observation.schema.json).
   For a pass, omit `created`, `product_result` and `observation_id` from
   the input. The collector derives them. Use strict UTC millisecond timestamps.
   A failure retains the actual connections (possibly none), an allowlisted
   failure code, `created` as a summary or null, and `product_result: null`.
   Use null if the created identity was reused or the resource does not match
   the plan. Omit the evidence argument on failure. Keep diagnostics private.

```js
// Use SDK results, never a private key or a caller-supplied duplicate count.
const evidence = createReachabilityEvidence({
  created, accepted, recovered, successors: [successor],
  source_retired_before_recovery: true
});
const { bytes } = createWebRtcReachabilityObservation(metadata, evidence);
```

The evidence collector lives in [webrtc-replay.mjs](../lab/transport/webrtc-replay.mjs).
**The evidence includes the original file and signed records.** Do not
commit it or upload it as a public CI artifact. Write the public observation
and private evidence to separate local files. See the
[SDK integration tests](../test/webrtc-reachability.test.mjs) for a complete
example with synthetic route metadata.

## Preserve and independently verify

```sh
node scripts/verify-r2-campaign.mjs record DIR PLAN_ID OBS_FILE EVIDENCE_FILE
node scripts/verify-r2-campaign.mjs record DIR PLAN_ID FAILURE_OBS_FILE
node scripts/verify-r2-campaign.mjs verify DIR PLAN_ID
```

The two record commands illustrate different attempts. Each claims
`attempts/PROFILE-N/` exclusively and writes `observation.json`, optional
`evidence.json` and finally `observation.id`. Retain the printed IDs separately
in an append-only observer log. Compare them to the verifier's ordered
`observation_ids` (profile order above, ascending attempt). A local filesystem
owner can replace the entire directory including the receipts. File checks
alone cannot detect that substitution. A missing, interrupted or failed attempt
requires preserving the run and starting a new plan. Never backfill a slot.

The public byte verifier checks shape, canonical form, content ID and internal
consistency. A pass also requires private replay against the pinned plan.
The verifier checks signed prefixes, custody, parent links, file bytes and state.

| Checkpoint | Sequence | Capsule | Head and authority |
| --- | --- | --- | --- |
| Created | 1 | C1 | H1 under A, fresh `mortalos:` ID |
| Accepted | 2 | C2 | H2 extends H1, A approval and B acceptance |
| Recovered | 2 | C2 | Exactly H2 and the same bytes as accepted |
| Successor | 3 | C3 | H3 extends H2, signed by B, unchanged file |

Each commit supplies three distinct signed logical copies and corresponding
SDK provider receipts. Replay checks every binding and chunk/fragment count,
damages one accepted copy, reproduces C2 from the two remaining copies and
requires recovery below quorum to fail. Duplicate counts cover the supplied
history and logical provider batches. Omitted external effects, actual A
shutdown, clock readings, ICE policy use, and physical path conditions require
separate operator evidence. The SDK providers share a process and use the
in-memory fragment transport.

Verification exits nonzero on malformed, incomplete, mixed, or duplicate
input. A complete run with any failure prints the ordered results and failure
codes and exits nonzero. Only 20/20 for each profile produces a passing
contract result. Run `npm run test:r2-reachability` for local SDK, simulated
matrix and Chromium host/host checks. The [private network pilot](R2_NETWORK_PILOT.md)
exercises the product against isolated networks. Physical multi-network
measurement and stage promotion remain separate work.
