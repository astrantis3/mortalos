import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { canonicalBytes, createLineage } from "../src/index.mjs";
import { decodeRelayFrame, decodeRelayMessageBytes } from "../src/transport/protocol.mjs";
import { buildLab } from "./build-lab.mjs";
import { startLabServer } from "./serve-lab.mjs";
import { verifyRestart } from "./verify-file-restart.mjs";

await buildLab();
const server = await startLabServer();
const browser = await chromium.launch({ headless: true });
const relayBodies = [];
const marker = "MORTALOS-DIRECT-WEBRTC-FILE-BYTES-DO-NOT-RELAY\n";
const requestedSize = Number(process.env.MORTALOS_VISIBLE_FILE_BYTES ?? Buffer.byteLength(marker) * 128);
assert.ok(Number.isSafeInteger(requestedSize) && requestedSize >= 1 && requestedSize <= 128 * 1024);
const source = Buffer.alloc(requestedSize);
source.fill(marker);

async function open(route, countSignatures = false) {
  const context = await browser.newContext();
  if (countSignatures) {
    // Count calls in B before the continuity module captures WebCrypto.
    // Do not retain keys, messages or signatures.
    await context.addInitScript(() => {
      let calls = 0;
      const sign = SubtleCrypto.prototype.sign;
      SubtleCrypto.prototype.sign = function (...args) {
        calls++;
        return Reflect.apply(sign, this, args);
      };
      Object.defineProperty(globalThis, "__testSignCount", { get: () => calls });
    });
  }
  const page = await context.newPage();
  page.on("request", (request) => {
    if (request.method() === "POST") relayBodies.push(request.postData() ?? "");
  });
  await page.goto(new URL(route, server.url).href, { waitUntil: "networkidle" });
  return { context, page };
}

async function diagnostic(page) {
  return page.evaluate(() => ({
    code: document.querySelector("#continuity-error-code")?.textContent,
    signs: globalThis.__testSignCount,
    snapshot: globalThis.__MORTALOS_LAB__.publicSnapshot().continuity,
    status: document.querySelector("#continuity-status")?.textContent
  }));
}

async function verifyPublishedLineage(room, expected) {
  // Replay in Node without B's key, browser state or cached verdict.
  const response = await fetch(new URL(`/v1/rooms/${room}/messages?after=0&limit=64`, server.url));
  assert.equal(response.status, 200);
  const { frames } = await response.json();
  const records = frames.map((frame) => decodeRelayFrame(frame).record).filter(Boolean);
  const [genesis, ...pulses] = records;
  assert.deepEqual(pulses.map(({ envelope }) => envelope.body.sequence), ["1", "2", "3"]);
  const { lineage } = createLineage(canonicalBytes(genesis.envelope));
  for (const { envelope, payload } of pulses) {
    assert.equal(lineage.append({
      envelopeBytes: canonicalBytes(envelope),
      eventPayloadBytes: canonicalBytes(payload)
    }).status, "accept");
  }
  assert.equal(lineage.snapshot().organism_id, expected.organism_id);
  assert.equal(lineage.snapshot().head_hash, expected.head_hash);
  assert.equal(lineage.head.next_state_root, expected.state_root);
}

async function runJourney(cut) {
  relayBodies.length = 0;
  const a = await open(cut === "before-accept" ? "/ko/#continuity-proof" : "/#continuity-proof");
  await a.page.locator("#continuity-file").setInputFiles({
    buffer: source,
    mimeType: "text/plain",
    name: "direct-proof.txt"
  });
  await a.page.click("#continuity-create");
  await a.page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.progress.create);
  const joinHref = await a.page.locator("#continuity-join-link").getAttribute("href");
  const join = new URL(joinHref);
  const b = await open(`${join.pathname}${join.search}${join.hash}`, cut !== "online");
  await b.page.click("#continuity-join");
  try {
    await b.page.waitForFunction(
      () => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.progress.join,
      null,
      { timeout: 30_000 }
    );
  } catch (error) {
    throw new Error(`visible file join failed: ${JSON.stringify({ a: await diagnostic(a.page), b: await diagnostic(b.page) })}`, { cause: error });
  }
  const joinedProof = await diagnostic(b.page);
  assert.deepEqual(joinedProof.snapshot.file.lineage, {
    head_hash: joinedProof.snapshot.participant.head_hash,
    organism_id: joinedProof.snapshot.participant.organism_id,
    sequence: joinedProof.snapshot.participant.sequence
  });
  await a.page.locator("#continuity-approve:enabled").waitFor({ timeout: 30_000 });
  assert.equal(await b.page.isEnabled("#continuity-continue"), false);
  await a.page.click("#continuity-approve");
  await b.page.locator("#continuity-accept:enabled").waitFor({ timeout: 30_000 });
  assert.equal(await b.page.isEnabled("#continuity-continue"), false);
  let blocked = true;
  let lostAck = false;
  const attempts = [];
  async function disconnectRelay() {
    await b.context.route("**/v1/rooms/**", async (route) => {
      const request = route.request();
      const publication = request.method() === "POST" && request.url().endsWith("/messages");
      if (publication) attempts.push(request.postDataBuffer());
      if (blocked) return route.abort();
      if (cut === "after-presence" && publication && !lostAck) {
        // Simulate a successful server write with a lost response.
        lostAck = true;
        const result = await route.fetch();
        assert.equal(result.status(), 201);
        return route.abort();
      }
      return route.continue();
    });
  }
  if (cut === "before-accept") {
    await disconnectRelay();
    await a.context.close();
  }
  await b.page.click("#continuity-accept");
  await b.page.dispatchEvent("#continuity-accept", "click");
  await b.page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.file.progress.handoff);
  const acceptedProof = await diagnostic(b.page);
  assert.deepEqual(acceptedProof.snapshot.file.lineage, {
    head_hash: acceptedProof.snapshot.participant.head_hash,
    organism_id: acceptedProof.snapshot.participant.organism_id,
    sequence: acceptedProof.snapshot.participant.sequence
  });
  assert.equal(acceptedProof.snapshot.participant.sequence, "2");
  assert.equal(acceptedProof.snapshot.participant.signing_authority, true);
  assert.equal(acceptedProof.snapshot.progress.handoff, true);
  if (cut !== "before-accept") {
    await a.page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.progress.handoff);
    await b.page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.publication.state === "synced");
    if (cut === "before-presence") await disconnectRelay();
    await a.page.click("#continuity-remove-a");
    const removedA = await diagnostic(a.page);
    assert.equal(removedA.snapshot.participant.signing_authority, false);
    assert.equal(removedA.snapshot.file.transport.resource_size, 0);
    assert.equal(removedA.snapshot.file.transport.signer_count, 0);
    assert.equal(removedA.snapshot.file.transport.transport, "none");
    await a.context.close();
  }
  if (cut === "online" || cut === "after-presence") {
    await b.page.waitForFunction(
      () => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.progress.offline,
      null,
      { timeout: 20_000 }
    );
    if (cut === "after-presence") await disconnectRelay();
  } else {
    assert.equal((await diagnostic(b.page)).snapshot.progress.offline, false);
  }
  assert.equal(await b.page.isEnabled("#continuity-continue"), true);
  await b.page.click("#continuity-continue");
  // A second event must have no effect, even if delivered to the disabled button.
  await b.page.dispatchEvent("#continuity-continue", "click");
  try {
    await b.page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.file.progress.continued);
  } catch (error) {
    throw new Error(`visible file continuation failed: ${JSON.stringify(await diagnostic(b.page))}`, { cause: error });
  }
  const [download] = await Promise.all([
    b.page.waitForEvent("download"),
    b.page.click("#continuity-download")
  ]);
  const downloaded = await readFile(await download.path());
  assert.deepEqual(downloaded, source);
  const proof = await diagnostic(b.page);
  assert.equal(proof.snapshot.file.progress.recovered, true);
  assert.equal(proof.snapshot.file.progress.continued, true);
  assert.equal(proof.snapshot.file.private_material_exposed, false);
  assert.equal(proof.snapshot.file.resource_size, source.byteLength);
  assert.deepEqual(proof.snapshot.file.lineage, {
    head_hash: proof.snapshot.participant.head_hash,
    organism_id: proof.snapshot.participant.organism_id,
    sequence: proof.snapshot.participant.sequence
  });
  assert.equal(proof.snapshot.participant.sequence, "3");
  assert.equal(proof.snapshot.participant.organism_id, joinedProof.snapshot.participant.organism_id);
  assert.notEqual(proof.snapshot.participant.state_root, acceptedProof.snapshot.participant.state_root);
  assert.equal(proof.snapshot.participant.pulse_count, 2);
  assert.equal(proof.snapshot.progress.continue, true);
  assert.equal(await b.page.isDisabled("#continuity-continue"), true);
  if (cut !== "online") {
    assert.ok(acceptedProof.signs > joinedProof.signs, "missing acceptance signatures");
    assert.ok(proof.signs > acceptedProof.signs, "missing continuation signatures");
    await b.page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.publication.state === "retrying");
    const local = await diagnostic(b.page);
    assert.equal(local.code, "—");
    assert.equal(local.snapshot.publication.pending, cut === "before-accept" ? 2 : 1);
    assert.match(await b.page.textContent("#continuity-publication"), /retry|재전송/u);
    assert.equal(await b.page.isDisabled("#continuity-accept"), true);
    assert.equal(await b.page.isDisabled("#continuity-continue"), true);
    assert.deepEqual(local.snapshot.participant, proof.snapshot.participant);
    assert.equal(local.signs, proof.signs);
    blocked = false;
  }
  await b.page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.publication.state === "synced");
  const synced = await diagnostic(b.page);
  assert.equal(synced.snapshot.publication.pending, 0);
  assert.deepEqual(synced.snapshot.participant, proof.snapshot.participant);
  assert.equal(synced.code, "—");
  assert.equal(synced.status, proof.status);
  assert.equal(await b.page.isDisabled("#continuity-continue"), true);
  if (cut !== "online") {
    assert.equal(synced.signs, proof.signs, "retry requested another signature");
    const sequences = attempts.map((bytes) => decodeRelayMessageBytes(bytes).record.envelope.body.sequence);
    assert.equal(lostAck, cut === "after-presence");
    assert.equal(sequences[0], cut === "before-accept" ? "2" : "3");
    assert.equal(sequences.at(-1), "3");
    assert.ok(attempts.length >= (cut === "before-presence" ? 2 : 3));
    for (let index = 1; index < sequences.length; index++) {
      if (sequences[index] === sequences[index - 1]) assert.deepEqual(attempts[index], attempts[index - 1]);
      else assert.deepEqual([sequences[index - 1], sequences[index]], ["2", "3"]);
    }
  }
  await verifyPublishedLineage(join.searchParams.get("room"), proof.snapshot.participant);
  const posted = relayBodies.join("\n");
  assert.ok(relayBodies.length >= 4, "relay inspection captured no meaningful control traffic");
  assert.equal(posted.includes(marker.trim()), false, "relay request exposed plaintext file marker");
  assert.equal(posted.includes(source.toString("base64url")), false, "relay request exposed encoded file bytes");
  assert.equal(
    posted.includes(source.subarray(0, 48).toString("base64url")),
    false,
    "relay request exposed an encoded file prefix"
  );
  assert.doesNotMatch(JSON.stringify(proof.snapshot), /private[_-]?key|privateKey|pkcs8|seed[_-]?bytes/iu);
  console.log(`- ${cut}: ${source.byteLength} exact bytes recovered, sequence 3 verified in Node, one copy rejected`);
  await b.context.close();
}

try {
  for (const cut of ["online", "before-accept", "before-presence", "after-presence"]) {
    await runJourney(cut);
  }
  await verifyRestart(server, source, verifyPublishedLineage);
  console.log("MortalOS visible real-file continuity: PASS");
  console.log("- Ordered byte-identical retry after relay failure and lost acknowledgement, no new signatures or duplicate records");
} finally {
  await browser.close();
  await server.close();
}
