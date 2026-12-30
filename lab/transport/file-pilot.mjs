// Explicit pilot on a private Lab origin. No URL, key or server list is accepted
// from signaling, a peer, the join URL, persistent storage or public snapshots.
import { decodeWebRtcSignal } from "./webrtc-peer.mjs";
import { canonicalBytes, parseJsonBytes } from "../../src/codec.mjs";

function check(ok) {
  if (!ok) throw new Error("FILE_PILOT_INVALID");
}

export async function requestPilotIce(room, role, round) {
  check(globalThis.isSecureContext === true && typeof room === "string" &&
    /^[A-Za-z0-9_-]{22}$/u.test(room) &&
    (role === "A" || role === "B") && (round === 1 || round === 2));
  const response = await fetch("/api/continuity-ice", {
    method: "POST", cache: "no-store", redirect: "error", mode: "same-origin",
    credentials: "same-origin", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room, role, round }),
    signal: AbortSignal.timeout(8000)
  });
  const length = Number(response.headers.get("content-length"));
  check(response.ok && response.headers.get("cache-control") === "no-store" &&
    response.headers.get("content-type")?.startsWith("application/json") &&
    Number.isSafeInteger(length) && length > 0 && length <= 16384);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(length);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      check(offset + value.length <= length);
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  check(offset === length);
  const ticket = parseJsonBytes(bytes, { maxBytes: 16384, maxDepth: 6 });
  check(Object.keys(ticket).length === 8 && ticket.format === "mortalos-file-pilot/1" && ticket.room === room &&
    ticket.role === role && ticket.round === round &&
    typeof ticket.nonce === "string" && /^nonce:[A-Za-z0-9_-]{21}[AQgw]$/u.test(ticket.nonce));
  const now = Math.floor(Date.now() / 1000);
  check(Number.isSafeInteger(ticket.expires) && ticket.expires > now + 15 && ticket.expires <= now + 600);
  const { iceServers, iceTransportPolicy } = ticket.ice;
  check(Object.keys(ticket.ice).length === 2 && Array.isArray(iceServers) &&
    ["host", "srflx", "relay"].includes(ticket.path));
  if (ticket.path === "relay") {
    check(iceTransportPolicy === "relay" && iceServers.length === 1);
    const [server] = iceServers;
    check(Object.keys(server).length === 3 && typeof server.urls === "string" && /^turns?:/u.test(server.urls) &&
      typeof server.username === "string" && server.username.startsWith(ticket.expires + ":") &&
      typeof server.credential === "string" && server.credential.length > 0);
  } else {
    check(round === 1 && iceTransportPolicy === "all" &&
      (ticket.path === "host" ? iceServers.length === 0 :
        iceServers.length === 1 && Object.keys(iceServers[0]).length === 1 &&
        typeof iceServers[0].urls === "string" && /^stuns?:/u.test(iceServers[0].urls)));
  }
  // The transport separately enforces its exact URL, data ownership and size contract.
  return ticket;
}

export function createFilePilot(role) {
  let round = 0;
  let boundRoom;
  let nonce;
  let remote;
  let expected;
  const routes = [];
  let created;
  let retiredHead;
  return Object.freeze({
    get round() { return round; },
    get routes() { return routes.slice(); },
    async begin(room) {
      check(round < 2 && routes.length === round && (round === 0 ||
        (boundRoom === room && routes[0].path_class !== "relay")));
      boundRoom = room;
      const next = ++round;
      const ticket = await requestPilotIce(room, role, next);
      if (next === 1) nonce = ticket.nonce;
      check(ticket.nonce === nonce && round === next);
      expected = ticket.path;
      return { ice: ticket.ice, nonce };
    },
    bindPeer(signal) {
      const { endpoint_id } = decodeWebRtcSignal(signal, role === "A" ? "answer" : "offer");
      if (round === 1 && !remote) remote = endpoint_id;
      check(round > 0 && remote === endpoint_id);
    },
    async sample(transport) {
      const route = await transport.selectedRoute();
      check(remote && routes.length === round - 1 && route.non_authority === true &&
        route.path_class === expected);
      routes.push(route);
    },
    rememberCreation(result) { created = result; },
    retire(head) { retiredHead = head; },
    download(accepted, recovered, successor) {
      check(routes.length === round && round > 0);
      const data = { format: "mortalos-file-pilot-export/1", role, routes };
      if (role === "A") {
        check(created && retiredHead);
        Object.assign(data, { created, retired_head: retiredHead });
      } else {
        check(accepted && recovered && successor);
        Object.assign(data, { accepted, recovered_capsule: recovered.capsule, successor });
      }
      const link = document.createElement("a");
      const url = URL.createObjectURL(new Blob([canonicalBytes(data)], { type: "application/json" }));
      link.download = "private-pilot-" + role + ".json";
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  });
}
