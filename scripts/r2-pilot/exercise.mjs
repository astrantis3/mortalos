import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { startGateway } from "./gateway.mjs";
import { canonicalBytes } from "../../src/codec.mjs";
import { decodeRelayMessageBytes, openResourcePlacementArtifact } from "../../src/transport/protocol.mjs";
import { statePackageResourceRoot } from "../../src/state/package.mjs";
import {
  createWebRtcReachabilityPlan, webRtcReachabilityNonce
} from "../../lab/transport/webrtc-reachability.mjs";

const gateway = await startGateway();
const manifest = JSON.parse(readFileSync("dist/lab/asset-manifest.json"));
const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("base64url");
const url = "http://127.0.0.1:8080";
const browsers = [];

async function connect(name) {
  // Compose starts the processes before their Playwright sockets are ready.
  // Only retry startup, never a handoff or a measured connection.
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const browser = await chromium.connect("ws://" + name + ":9090/pilot", {
        timeout: Math.max(1, deadline - Date.now())
      });
      browsers.push(browser);
      return browser;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
}

function preregister(file) {
  const paths = [["host"], ["srflx"], ["relay"], ["host", "relay"]];
  const profiles = ["lan-direct", "nat-stun", "forced-turn", "reconnect-fallback"];
  return createWebRtcReachabilityPlan({
    format: "mortalos-webrtc-reachability-plan/2", claim_scope: "single-operator-reachability",
    non_authority: true, timeout_ms: 180000, campaign_nonce: randomBytes(32).toString("base64url"),
    ice_policy_digest: digest("preflight-only: isolated coturn UDP REST 300s, host then relay or relay"),
    deployment: { source_commit: manifest.source_commit, source_tree: process.env.MORTALOS_SOURCE_TREE,
      asset_digest: manifest.asset_digest },
    resource: { resource_bytes: file.length, resource_root: statePackageResourceRoot(file),
      resource_digest: digest(file) },
    profiles: profiles.map((profile, i) => ({ profile, attempts: 20, expected_path_classes: paths[i] }))
  });
}

const snapshot = page => page.evaluate(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity);
async function save(page, selector, path) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
  await download.saveAs(path);
}

async function exercise(a, b, file, fallback) {
  const dir = "/proof/" + (fallback ? "fallback" : "relay-" + file.length);
  mkdirSync(dir);
  const profile = fallback ? "reconnect-fallback" : "forced-turn";
  const paths = fallback ? ["host", "relay"] : ["relay"];
  const plan = preregister(file);
  const trial = gateway.start(paths, webRtcReachabilityNonce(plan.bytes, profile, 1));
  writeFileSync(dir + "/original.bin", file);
  writeFileSync(dir + "/plan.json", plan.bytes);
  const started_at = new Date().toISOString();
  const posted = [];
  const signals = [];
  const errors = [];
  for (const page of [a, b]) {
    // Internal bridges have no default Internet route. Restrict the non-default
    // interface permission to the two disposable LAN contexts and loopback.
    if (fallback) await page.context().grantPermissions(["camera"], { origin: url });
    await page.addInitScript(() => {
      let calls = 0;
      const sign = SubtleCrypto.prototype.sign;
      SubtleCrypto.prototype.sign = function (...args) {
        calls++;
        return Reflect.apply(sign, this, args);
      };
      Object.defineProperty(globalThis, "__pilotSignCount", { get: () => calls });
    });
    page.setDefaultTimeout(45000);
    page.on("pageerror", () => errors.push("page error"));
    page.on("request", request => {
      if (new URL(request.url()).origin !== url) errors.push("external request");
      if (request.method() !== "POST") return;
      posted.push(request.postDataBuffer().toString());
      if (request.url().endsWith("/messages")) {
        const { control } = decodeRelayMessageBytes(request.postDataBuffer());
        if (control) {
          const { payload } = openResourcePlacementArtifact(control);
          signals.push(JSON.parse(payload.signal).sdp);
        }
      }
    });
  }
  const fileInput = a.locator("#continuity-file");
  const select = bytes => fileInput.setInputFiles({
    name: "trial.bin", mimeType: "application/octet-stream", buffer: bytes
  });
  const clickTwice = async (page, selector) => {
    await page.click(selector);
    await page.dispatchEvent(selector, "click");
  };
  let step = "load";
  try {
    await a.goto(url + "/?pilot=1", { waitUntil: "domcontentloaded" });
    await a.waitForFunction(() => Boolean(globalThis.__MORTALOS_LAB__));
    for (const invalid of [0, 131073]) {
      await select(Buffer.alloc(invalid));
      assert(await a.isDisabled("#continuity-create"));
    }
    assert.equal(trial.issued.size, 0);
    await select(file);
    step = "create";
    await clickTwice(a, "#continuity-create");
    const link = a.locator("#continuity-join-link");
    await link.waitFor();
    const join = new URL(await link.getAttribute("href"));
    assert.equal(join.origin, url);
    assert.equal(join.searchParams.get("pilot"), "1");
    const first = await snapshot(a);
    assert.equal(first.file.lineage.sequence, "1");
    step = "join";
    await b.goto(url + "/ko/" + join.search + join.hash, { waitUntil: "domcontentloaded" });
    await b.waitForFunction(() => Boolean(globalThis.__MORTALOS_LAB__));
    await clickTwice(b, "#continuity-join");
    await a.locator("#continuity-approve:enabled").waitFor({ timeout: 24000 });
    assert.deepEqual((await snapshot(b)).file.lineage, first.file.lineage);
    const signs = page => page.evaluate(() => globalThis.__pilotSignCount);
    const beforeA = await signs(a);
    const beforeB = await signs(b);
    if (fallback) {
      step = "interrupt and reconnect";
      await a.evaluate(() => globalThis.__MORTALOS_P2P_PLACEMENT__.closeTransport());
      await clickTwice(a, "#continuity-reconnect");
      await a.locator("#continuity-approve:enabled").waitFor();
      assert.deepEqual((await snapshot(b)).file.lineage, first.file.lineage);
    }
    step = "verify paths";
    assert.equal(await signs(a), beforeA);
    assert.equal(await signs(b), beforeB);
    assert.equal(signals.length, paths.length * 2);
    assert.equal(trial.issued.size, paths.length * 2);
    assert((trial.issued.get("A1") === trial.issued.get("B1")) === fallback);
    assert.equal(new Set(trial.redactions).size, 4);
    for (const page of [a, b]) {
      const state = await snapshot(page);
      assert.deepEqual(state.file.routes.map(r => r.path_class), paths);
      for (const route of state.file.routes) {
        assert.equal(route.local_route_class, route.path_class);
        assert.equal(route.remote_route_class, route.path_class);
      }
    }
    step = "handoff";
    await clickTwice(a, "#continuity-approve");
    await b.locator("#continuity-accept:enabled").waitFor();
    await clickTwice(b, "#continuity-accept");
    await a.locator("#continuity-remove-a:enabled").waitFor();
    const accepted = await snapshot(b);
    assert.equal(await signs(a), beforeA + 1);
    assert.equal(await signs(b), beforeB + 4);
    assert.equal(accepted.file.lineage.sequence, "2");
    assert.equal(accepted.participant.signing_authority, true);
    assert.deepEqual((await snapshot(a)).file.lineage, accepted.file.lineage);
    step = "retire A";
    await a.click("#continuity-remove-a");
    assert.equal((await snapshot(a)).participant.signing_authority, false);
    await save(a, "#continuity-private-export", dir + "/a.json");
    const publicA = JSON.stringify(await snapshot(a));
    await a.context().close();
    assert(a.isClosed());
    step = "offline B";
    await b.context().setOffline(true);
    await b.waitForFunction(() => !navigator.onLine);
    await clickTwice(b, "#continuity-continue");
    await b.locator("#continuity-download").waitFor();
    await save(b, "#continuity-download", dir + "/download.bin");
    await save(b, "#continuity-private-export", dir + "/b.json");
    const last = await snapshot(b);
    assert.equal(await signs(b), beforeB + 8);
    assert.equal(last.file.lineage.sequence, "3");
    assert.equal(last.file.lineage.organism_id, first.file.lineage.organism_id);
    assert.equal(last.file.valid_copies, 2);
    assert(last.publication.pending >= 1);
    assert(await b.isDisabled("#continuity-continue"));
    assert(await b.isDisabled("#continuity-accept"));
    const publicText = publicA + JSON.stringify(last) + posted.join("\n") + signals.join("\n");
    assert.doesNotMatch(publicA + JSON.stringify(last), /private[_-]?key|pkcs8|iceServers|username|credential|candidate:|a=ice-/iu);
    for (const secret of trial.redactions) {
      assert(!publicText.includes(secret));
      assert(!readFileSync(dir + "/a.json", "utf8").includes(secret));
      assert(!readFileSync(dir + "/b.json", "utf8").includes(secret));
    }
    if (file.length > 32) assert(!publicText.includes(file.subarray(0, 32).toString("base64url")));
    assert.deepEqual(errors, []);
    writeFileSync(dir + "/trial.json", canonicalBytes({
      profile, started_at, completed_at: new Date().toISOString(), plan_id: plan.plan_id,
      source_retired_before_recovery: true, preflight: true
    }));
    console.log(profile, file.length, "bytes. A retired, B offline, 1 -> 2 -> 3.", paths.join(" -> "));
  } catch (error) {
    console.error("Trial failed during", step);
    console.error("Candidate classes only", signals.map(s => s.match(/typ (host|srflx|relay)/gu)));
    for (const page of [a, b]) {
      if (page.isClosed()) continue;
      const state = await snapshot(page).catch(() => null);
      if (state) console.error(state.role, state.file.progress, state.file.routes.map(r => r.path_class),
        await page.textContent("#continuity-error-code"));
    }
    throw error;
  } finally {
    for (const page of [a, b]) await page.context().close().catch(() => {});
  }
}

try {
  const a = await connect("a");
  const b = await connect("b");
  const lan = await connect("lan");
  await exercise(await a.newPage(), await lan.newPage(), randomBytes(6016), true);
  for (const size of [1, 6016, 131072]) {
    await exercise(await a.newPage(), await b.newPage(), randomBytes(size), false);
  }
} finally {
  for (const browser of browsers) await browser.close().catch(() => {});
  await gateway.close();
}
