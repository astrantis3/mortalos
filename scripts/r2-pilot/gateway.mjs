import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseJsonBytes } from "../../src/codec.mjs";
import { startLabServer } from "../serve-lab.mjs";

function startTurn(secret, addresses, dir) {
  // REST shared secret stays in the coordinator's private tmpfs. Only
  // short-lived per-endpoint usernames and passwords reach Chromium.
  const path = join(dir, "turn.conf");
  writeFileSync(path, [
    "realm=pilot.invalid", "listening-port=3478", "no-cli", "no-tls", "no-dtls",
    "no-tcp-relay", "no-multicast-peers", "no-software-attribute",
    "min-port=49160", "max-port=49260", "relay-threads=1",
    "use-auth-secret", "static-auth-secret=" + secret,
    "pidfile=" + join(dir, "turn.pid"), "userdb=" + join(dir, "turn.db"),
    "log-file=stdout", "no-stdout-log", "no-syslog",
    ...addresses.map(ip => "listening-ip=" + ip),
    "relay-ip=" + addresses[0],
    "denied-peer-ip=0.0.0.0-255.255.255.255", "allowed-peer-ip=" + addresses[0]
  ].join("\n") + "\n", { mode: 0o600 });
  return spawn("turnserver", ["-c", path], { stdio: "ignore" });
}

export function issueTicket({ secret, address, nonce, path, room, role, round, now }) {
  const expires = now + 300;
  const ice = { iceTransportPolicy: "all", iceServers: [] };
  if (path === "relay") {
    const username = expires + ":" + randomBytes(18).toString("base64url");
    ice.iceTransportPolicy = "relay";
    ice.iceServers.push({
      urls: "turn:" + address + ":3478?transport=udp",
      username, credential: createHmac("sha1", secret).update(username).digest("base64")
    });
  } else if (path === "srflx") {
    ice.iceServers.push({ urls: "stun:" + address + ":3478" });
  }
  return { format: "mortalos-file-pilot/1", room, role, round, nonce, expires, path, ice };
}

// Test-only private gateway. Never register this issuer on the public Lab.
export async function startGateway() {
  const addresses = Object.values(networkInterfaces()).flat()
    .filter(entry => !entry.internal && entry.family === "IPv4").map(entry => entry.address);
  if (addresses.length !== 2) throw new Error("Expected exactly two pilot networks");
  const dir = mkdtempSync("/dev/shm/r2-");
  const secret = randomBytes(32).toString("hex");
  const turn = startTurn(secret, addresses, dir);
  const lab = await startLabServer();
  let current;
  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/api/continuity-ice") {
        if (req.method !== "POST" || req.headers.origin !== "http://127.0.0.1:8080" ||
            req.headers["content-type"] !== "application/json" || !current) throw new Error();
        const parts = [];
        let size = 0;
        for await (const part of req) {
          if ((size += part.length) > 512) throw new Error();
          parts.push(part);
        }
        const { role, round, room } = parseJsonBytes(Buffer.concat(parts), { maxBytes: 512, maxDepth: 2 });
        const slot = role + round;
        const address = req.socket.localAddress;
        if (!addresses.includes(address) || typeof room !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(room) ||
            !["A", "B"].includes(role) || ![1, 2].includes(round) ||
            !current.paths[round - 1] || current.issued.has(slot) ||
            (role === "B" && !current.issued.has("A" + round)) ||
            (round === 2 && (!current.issued.has("B1") || current.issued.get(role + "1") !== address)) ||
            (current.room ? room !== current.room : slot !== "A1")) throw new Error();
        current.room = room;
        current.issued.set(slot, address);
        const ticket = issueTicket({
          secret, address, room, role, round, path: current.paths[round - 1],
          nonce: current.nonce, now: Math.floor(Date.now() / 1000)
        });
        if (ticket.path === "relay") {
          const { credential, username } = ticket.ice.iceServers[0];
          current.redactions.push(credential, username);
        }
        const bytes = Buffer.from(JSON.stringify(ticket));
        res.writeHead(200, {
          "content-type": "application/json", "cache-control": "no-store", "content-length": bytes.length
        }).end(bytes);
        return;
      }
      const target = new URL(lab.url);
      const upstream = request({
        hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers
      }, incoming => {
        res.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(res);
      });
      upstream.on("error", () => res.writeHead(502).end());
      req.pipe(upstream);
    } catch {
      res.writeHead(400, { "cache-control": "no-store" }).end();
    }
  });
  await new Promise(resolve => server.listen(8080, "0.0.0.0", resolve));
  await delay(500);
  if (turn.exitCode !== null) throw new Error("Private TURN service failed to start");
  return {
    start(paths, nonce) {
      current = { paths, nonce, issued: new Map(), redactions: [] };
      return current;
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await lab.close();
      turn.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
