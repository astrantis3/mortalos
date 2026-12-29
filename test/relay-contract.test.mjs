import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalBytes } from "../src/index.mjs";
import { createRelayFrame, createRelayMessage } from "../src/transport/protocol.mjs";
import { createContinuityPublication } from "../lab/continuity-publication.mjs";
import { HttpRelayTransport } from "../lab/transport/http-relay.mjs";
import { resolveWindowsWorkerdBinary } from "../scripts/resolve-workerd-binary.mjs";
import { RELAY_RATE_POLICY, relayTwoBrowserRequestBudget } from "../src/transport/relay-policy.mjs";

test("HTTP relay publisher owns borrowed bytes before the network await", async () => {
  const originalFetch = globalThis.fetch;
  let release;
  let observed;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  try {
    globalThis.fetch = async (request) => {
      observed = new Uint8Array(await request.clone().arrayBuffer());
      await barrier;
      return new Response('{"accepted":true}', {
        headers: { "content-type": "application/json" },
        status: 200
      });
    };
    const transport = new HttpRelayTransport({
      baseUrl: "https://relay.test",
      endpointId: "endpoint-a",
      roomId: "A".repeat(22)
    });
    const borrowed = new Uint8Array([1, 2, 3, 4]);
    const publishing = transport.publish(borrowed);
    borrowed.fill(9);
    release();
    await publishing;
    assert.deepEqual(observed, new Uint8Array([1, 2, 3, 4]));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("publication retries owned bytes in order after a timeout or unrelated acknowledgement", async (t) => {
  const lifecycle = JSON.parse(await readFile(new URL("./vectors/lifecycle.json", import.meta.url)));
  const messages = lifecycle.steps.slice(0, 2).map((step) => canonicalBytes(createRelayMessage(step)));
  const observed = [];
  const transport = {
    async publish(bytes, signal) {
      observed.push(bytes.slice());
      if (observed.length === 1) {
        bytes.fill(0);
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      if (observed.length === 2) return { frame: createRelayFrame(2, messages[1]) };
      return { frame: createRelayFrame(observed.length - 2, bytes), duplicate: true };
    }
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = createContinuityPublication(transport, () => {});
  const original = messages[0].slice();
  queue.enqueue(original);
  original.fill(1);
  queue.enqueue(messages[1]);
  assert.deepEqual(observed, [messages[0]]);
  for (const elapsed of [10_000, 3_000]) {
    t.mock.timers.tick(elapsed);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(queue.snapshot, { pending: 2, state: "retrying" });
  }
  t.mock.timers.tick(6_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(observed, [messages[0], messages[0], messages[0], messages[1]]);
  assert.deepEqual(queue.snapshot, { pending: 0, state: "synced" });
  queue.close();
});

test("closing a publication cancels the in-flight request and all further delivery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let active;
  const transport = {
    publish(bytes, signal) {
      calls++;
      active = signal;
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
  };
  const queue = createContinuityPublication(transport, () => {});
  queue.enqueue(new Uint8Array([1]));
  queue.enqueue(new Uint8Array([2]));
  queue.close();
  assert.equal(active.aborted, true);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.equal(calls, 1);
  assert.equal(queue.snapshot.pending, 0);
});

test("relay cadence keeps two active browsers plus an explicit burst below the shared room ceiling", () => {
  const budget = relayTwoBrowserRequestBudget();
  assert.deepEqual(budget, {
    burst: 48,
    ceiling: 300,
    per_endpoint: 102,
    steady_state: 204,
    worst_case: 252
  });
  assert.ok(budget.worst_case < RELAY_RATE_POLICY.room_requests_per_minute);
});

test("relay Worker is room-sharded, SQLite-backed, bounded, hibernatable, and authority-neutral", async () => {
  const source = await readFile(new URL("../relay/worker.mjs", import.meta.url), "utf8");
  const config = JSON.parse(await readFile(new URL("../relay/wrangler.jsonc", import.meta.url), "utf8"));
  assert.match(source, /MORTALOS_ROOM\.getByName\(roomId\)/);
  assert.match(source, /ctx\.storage\.sql\.exec/);
  assert.match(source, /ctx\.acceptWebSocket\(pair\[1\]\)/);
  assert.match(source, /await this\.publish[\s\S]*?peer\.send/);
  assert.match(source, /await this\.ctx\.storage\.setAlarm/);
  assert.match(source, /RELAY_LIMITS\.room_messages/);
  assert.match(source, /RELAY_LIMITS\.room_bytes/);
  assert.doesNotMatch(source, /accepted\s*[:=]|verdict\s*[:=]|private[_-]?key/i);
  assert.deepEqual(config.durable_objects.bindings, [{ name: "MORTALOS_ROOM", class_name: "MortalOSRoom" }]);
  assert.deepEqual(config.migrations, [{ tag: "v1", new_sqlite_classes: ["MortalOSRoom"] }]);
  assert.equal(config.routes[0].pattern, "relay.mortal-os.com");
  assert.equal(config.env.preview.name, "mortalos-relay-preview");
  assert.notEqual(config.env.preview.vars.ALLOWED_ORIGIN, config.vars.ALLOWED_ORIGIN);
});

test("Windows workerd resolution prefers the plugin-local compatible binary when both layouts exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "mortalos-workerd-layout-"));
  const nested = join(
    root,
    "node_modules",
    "@cloudflare",
    "vitest-plugin",
    "node_modules",
    "@cloudflare",
    "workerd-windows-64",
    "bin",
    "workerd.exe"
  );
  const hoisted = join(
    root,
    "node_modules",
    "@cloudflare",
    "workerd-windows-64",
    "bin",
    "workerd.exe"
  );
  try {
    await mkdir(join(nested, ".."), { recursive: true });
    await mkdir(join(hoisted, ".."), { recursive: true });
    await writeFile(nested, "plugin-local");
    await writeFile(hoisted, "hoisted");
    assert.equal(await resolveWindowsWorkerdBinary(root), nested);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows workerd resolution falls back to the hoisted binary and rejects a missing install", async () => {
  const root = await mkdtemp(join(tmpdir(), "mortalos-workerd-layout-"));
  const hoisted = join(
    root,
    "node_modules",
    "@cloudflare",
    "workerd-windows-64",
    "bin",
    "workerd.exe"
  );
  try {
    await mkdir(join(hoisted, ".."), { recursive: true });
    await writeFile(hoisted, "hoisted");
    assert.equal(await resolveWindowsWorkerdBinary(root), hoisted);
    await rm(hoisted, { force: true });
    await assert.rejects(resolveWindowsWorkerdBinary(root), /installed workerd Windows binary was not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
