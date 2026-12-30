import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createFilePilot, requestPilotIce } from "../lab/transport/file-pilot.mjs";
import { encodeWebRtcSignal } from "../lab/transport/webrtc-peer.mjs";
import { issueTicket } from "../scripts/r2-pilot/gateway.mjs";

const room = randomBytes(16).toString("base64url");
const nonce = "nonce:" + randomBytes(16).toString("base64url");
const secret = randomBytes(32).toString("hex");
const offer = endpoint_id => encodeWebRtcSignal({ endpoint_id, type: "offer", sdp: "v=0\r\n" });
function ticket(overrides = {}) {
  return issueTicket({
    room, role: "B", round: 1, nonce, path: "relay", secret, address: "turn.example.test",
    now: Math.floor(Date.now() / 1000), ...overrides
  });
}
function response(data, options = {}) {
  const body = JSON.stringify(data);
  return new Response(body, { headers: {
    "content-type": "application/json", "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(body)), ...options
  } });
}

function setup(t) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  Object.defineProperty(globalThis, "isSecureContext", { value: true, configurable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "isSecureContext", descriptor);
    else delete globalThis.isSecureContext;
  });
}

test("same-origin short-lived TURN tickets are unique and never include the signing secret", async t => {
  setup(t);
  const a = ticket({ role: "A" });
  const b = ticket();
  assert.notEqual(a.ice.iceServers[0].credential, b.ice.iceServers[0].credential);
  assert.notEqual(a.ice.iceServers[0].username, b.ice.iceServers[0].username);
  assert(!JSON.stringify(b).includes(secret));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/continuity-ice");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.method, "POST");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.deepEqual(JSON.parse(options.body), { room, role: "B", round: 1 });
    return response(b);
  });
  const result = await requestPilotIce(room, "B", 1);
  assert.equal(result.ice.iceTransportPolicy, "relay");
  assert.equal(result.ice.iceServers[0].credential, b.ice.iceServers[0].credential);
});

test("reject expired, cached, mismatched, malformed or oversized tickets before opening a peer", async t => {
  setup(t);
  let next;
  t.mock.method(globalThis, "fetch", async () => next);
  const now = Math.floor(Date.now() / 1000);
  for (const candidate of [
    response(ticket({ role: "A" })), response(ticket({ room: "other" })),
    response(ticket({ round: 2 })), response(ticket({ now: now - 301 })),
    response(ticket({ now: now + 700 })), response(ticket({ nonce: "nonce:bad" })),
    response({ ...ticket(), extra: true }), response({ ...ticket(), ice: ticket({ path: "host" }).ice }),
    response(ticket(), { "cache-control": "public" }), response(ticket(), { "content-length": "1" }),
    response(ticket(), { "content-length": "16385" }), response(ticket(), { "content-type": "text/html" })
  ]) {
    next = candidate;
    await assert.rejects(requestPilotIce(room, "B", 1), /FILE_PILOT_INVALID/u);
  }
  Object.defineProperty(globalThis, "isSecureContext", { value: false });
  next = response(ticket());
  await assert.rejects(requestPilotIce(room, "B", 1), /FILE_PILOT_INVALID/u);
});

test("replacement retains the room, peer and slot, requires relay and cannot run twice", async t => {
  setup(t);
  const pilot = createFilePilot("B");
  const first = ticket({ path: "host" });
  const second = ticket({ round: 2 });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => response(calls++ ? second : first));
  const opening = pilot.begin(room);
  await assert.rejects(pilot.begin(room));
  await opening;
  pilot.bindPeer(offer("A-one"));
  await assert.rejects(pilot.sample({ selectedRoute: () => ({ non_authority: true, path_class: "relay" }) }));
  await pilot.sample({ selectedRoute: () => ({ non_authority: true, path_class: "host" }) });
  await assert.rejects(pilot.begin("another"));
  const fresh = await pilot.begin(room);
  assert.equal(fresh.ice.iceTransportPolicy, "relay");
  assert.throws(() => pilot.bindPeer(offer("A-two")));
  pilot.bindPeer(offer("A-one"));
  await pilot.sample({ selectedRoute: () => ({ non_authority: true, path_class: "relay" }) });
  await assert.rejects(pilot.begin(room));
  assert.equal(calls, 2);
  assert.deepEqual(pilot.routes.map(entry => entry.path_class), ["host", "relay"]);
  assert(!JSON.stringify(pilot).includes(second.ice.iceServers[0].credential));
});

test("a changed slot or another direct ticket cannot replace the first connection", async t => {
  setup(t);
  let next;
  t.mock.method(globalThis, "fetch", async () => response(next));
  for (const replacement of [
    ticket({ round: 2, nonce: "nonce:" + randomBytes(16).toString("base64url") }),
    ticket({ round: 2, path: "host" })
  ]) {
    const pilot = createFilePilot("B");
    next = ticket({ path: "srflx" });
    await pilot.begin(room);
    pilot.bindPeer(offer("A"));
    await pilot.sample({ selectedRoute: () => ({ non_authority: true, path_class: "srflx" }) });
    next = replacement;
    await assert.rejects(pilot.begin(room));
    assert.equal(pilot.routes.length, 1);
  }
});
