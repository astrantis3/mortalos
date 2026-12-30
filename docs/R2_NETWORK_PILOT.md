# Private WebRTC file pilot

Run `npm run verify:r2-pilot` from a clean, committed checkout with Node,
Docker Engine in Linux container mode and Docker Compose v2 or newer. The
build downloads Playwright, locked dependencies and coturn. The rehearsal
itself uses internal Docker networks with no published ports. The runner
uses a random Compose project name and removes its containers, networks,
proof volume and test image on exit. Docker may retain dependency layers.
Use a dedicated test machine. Avoid interrupting cleanup.

This exercises the standard Lab file controls and SDK. No real user file or
public TURN account is needed. The private gateway and its issuer run only
inside the rehearsal. The public Lab uses its previous direct-only defaults.

| Case | Topology and checkpoint |
| --- | --- |
| Forced TURN | Separate Chromium containers on different internal bridges. A and B both observe relay candidates for 1, 6,016 and 131,072 bytes. |
| Reconnect | Two containers on the same bridge first agree on host. After transfer the operator closes the channel and reconnects both endpoints via TURN before approval. |
| Boundary | Empty and 131,073-byte selections must be rejected before ticket issuance. |
| Offline verification | A removes authority and closes its browser context. B goes offline, recovers the file, downloads it and commits sequence 3 with publication pending. A separate network-disabled container C verifies four read-only evidence sets. |

The LAN case grants a synthetic camera permission to disposable Chromium
contexts on the loopback test origin. Chromium otherwise omitted host
candidates on the internal bridge without a default route. No media stream
is opened. The TURN-only runs need no media permission. The browsers use
separate processes and profiles on one Docker host. The test retires A's
context, while the test browser service can serve the next fresh context.

## Product and operator boundary

- On the controlled origin, `?pilot=1` opts into the private flow. The join
  link carries this flag and the room token. It never supplies an ICE server,
  TURN password or policy. Opening a link alone does not request credentials.
- On creation or joining, each endpoint POSTs just its room, role and round to
  `/api/continuity-ice` on the same origin. The operator fixes a disposable
  preflight plan and slot before creation. The reply binds the expected route,
  SDK genesis nonce, bounded ICE configuration and expiration to this request.
  Missing or invalid configuration stops the pilot. It cannot silently switch
  to direct traffic. Existing ICE checks apply on both offers and answers.
- The private test gateway issues at most one ticket per role and round. It
  creates a random coturn REST secret for this run in memory and private
  tmpfs. TURN usernames and passwords last five minutes. The test uses UDP
  inside the bridges. The browser never receives the shared signing secret.
  The broker trusts the isolated harness. A public deployment would need
  operator authentication, admission controls, rate limits and separate
  credential infrastructure. Do not publish the test gateway or browser ports.
- The HTTP room relay sees public records and WebRTC signaling including SDP.
  File-bearing messages travel on the WebRTC DataChannel. Route summaries
  contain normalized classes only. They establish no custody rights.
- A can request one replacement after receiving B's request and before
  approving it. The connection must keep the same peer identifiers, room
  and genesis slot. B sends its existing request first. A checks it before
  transmitting the original Capsule again. B compares the full canonical
  material before proceeding. The test double-clicks actions, checks live
  signing counts and requires zero new signatures during reconnection.
  Start a new room after a failed replacement. Automatic arbitrary network
  recovery and switching after a signed proposal are outside this pilot.
- A and B each explicitly download private verification material in the
  pilot. These exports include the file and signed history. Never publish
  them. No authority key, ICE password or raw SDP belongs in an export.
  Stage 2 restart recovery remains separate. A restored session cannot
  reconstruct a missing pre-restart route sample.

## What C verifies

The offline verifier checks the local build identity and digests, matches
the original and downloaded bytes, verifies A's observed handoff head,
then uses the [R2 replay contract](R2_REACHABILITY.md) for the exact
1 → 2 → 2 → 3 checkpoints, all nine copy/receipt pairs, damaged-copy and
below-quorum checks. Each case has its own disposable plan. No observation
is written into a live campaign. The one operator controls the input files,
clock, reported network conditions and browser lifecycle. The offline
verifier cannot independently attest those physical events.

The four cases do not establish real-device NAT traversal, STUN reachability,
provider independence, an 80-attempt field run or S7 readiness.
