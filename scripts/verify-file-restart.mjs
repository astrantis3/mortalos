import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { decodeRelayMessageBytes } from "../src/transport/protocol.mjs";

const proof = page => page.evaluate(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity);

async function download(page, expected) {
  const [item] = await Promise.all([
    page.waitForEvent("download"), page.click("#continuity-download")
  ]);
  assert.equal(item.suggestedFilename(), "restart.txt");
  assert.deepEqual(await readFile(await item.path()), expected);
}

// Faults stay inside the test profile. Never send the CryptoKey to Node or to
// the Lab harness, and never inject a cached verdict into production code.
async function fixture(page, action) {
  return page.evaluate(async action => {
    const request = indexedDB.open("mortalos-file-custody-v1");
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const other = action === "key" ? await crypto.subtle.generateKey(
      "Ed25519", false, ["sign", "verify"]
    ) : null;
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("custody", "readwrite");
        const store = tx.objectStore("custody");
        const get = store.get(action === "rollback" ? "test" : "B");
        let copies;
        tx.oncomplete = () => resolve(copies);
        tx.onabort = () => reject(tx.error);
        get.onsuccess = () => {
          const value = get.result;
          if (action === "expired") {
            copies = { phase: value.phase, key: Object.hasOwn(value, "privateKey"),
              pending: value.manifest.outbox.length - value.delivered.length };
            return;
          }
          if (action === "copies") {
            copies = value.copies;
            return;
          }
          if (action === "backup") {
            store.put(value, "test");
            return;
          }
          if (action === "key") value.privateKey = other.privateKey;
          if (action === "claim") value.phase = "signing";
          if (action === "journal") value.manifest.journal.pop();
          if (action === "head") value.manifest.head_hash += "-changed";
          if (action === "outbox") value.manifest.outbox = [];
          if (action === "damage" || action === "quorum") value.copies[0] = "AAAA";
          if (action === "encoding") value.copies[0] = "!" + value.copies[0].slice(1);
          if (action === "missing") value.copies.shift();
          if (action === "duplicate") value.copies[0] = value.copies[1];
          if (action === "quorum") value.copies[1] = "BBBB";
          store.put(value, "B");
          if (action === "rollback") store.delete("test");
        };
      });
    } finally {
      db.close();
    }
  }, action);
}

// Verify just the signed copies in a fresh process while the relay is still
// blocked. No browser verdict, saved key or private signing journal is input.
async function verifyOffline(page, expected, source) {
  const copies = await fixture(page, "copies");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { decodeBase64Url, encodeBase64Url, recoverContinuityCopyQuorum,
      verifyContinuityCapsule } from "${new URL("../src/index.mjs", import.meta.url).href}";
    const copies = JSON.parse(readFileSync(0, "utf8")).map(value => decodeBase64Url(value));
    const result = recoverContinuityCopyQuorum({ copies, quorum: 2 });
    const verified = verifyContinuityCapsule(result.capsule_bytes);
    process.stdout.write(JSON.stringify([verified.organism_id, verified.head_hash,
      verified.state_root, encodeBase64Url(verified.resource_bytes)]));
  `], { input: JSON.stringify(copies), encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr);
  const [id, head, state, bytes] = JSON.parse(child.stdout);
  assert.deepEqual([id, head, state], [expected.organism_id, expected.head_hash, expected.state_root]);
  assert.deepEqual(Buffer.from(bytes, "base64url"), source);
}

async function readOnly(page, expiredSource = null) {
  await page.click("#continuity-restore");
  await page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.retention === "readonly");
  const state = await proof(page);
  assert.ok(!state.participant?.signing_authority);
  assert.equal(state.publication, null);
  assert.equal(await page.isDisabled("#continuity-continue"), true);
  assert.equal(await page.isVisible("#continuity-download"), Boolean(expiredSource));
  if (expiredSource) await download(page, expiredSource);
}

export async function verifyRestart(server, source, verifyPublishedLineage) {
  for (const mode of ["offline", "delivered", "abort"]) {
    await restartJourney(server, source, verifyPublishedLineage, mode);
  }
}

async function restartJourney(server, source, verifyPublishedLineage, mode) {
  const pendingAt2 = mode === "delivered" ? 0 : 1;
  const root = await mkdtemp(join(tmpdir(), "mortalos-file-restart-"));
  let a;
  let b;
  let cut = false;
  const attempts = [];
  const requests = [];
  async function launchB(url) {
    b = await chromium.launchPersistentContext(join(root, "B"), { headless: true });
    await b.route("**/v1/rooms/**", route => {
      const request = route.request();
      if (request.method() === "POST" && request.url().endsWith("/messages")) {
        attempts.push(request.postDataBuffer());
      }
      requests.push(request.url());
      return cut ? route.abort() : route.continue();
    });
    const page = b.pages()[0] ?? await b.newPage();
    await page.goto(url);
    return page;
  }

  try {
    a = await chromium.launchPersistentContext(join(root, "A"), { headless: true });
    const origin = a.pages()[0] ?? await a.newPage();
    await origin.goto(server.url);
    await origin.locator("#continuity-file").setInputFiles({
      buffer: source, mimeType: "text/plain", name: "restart.txt"
    });
    await origin.click("#continuity-create");
    await origin.locator("#continuity-join-link:visible").waitFor();
    const link = await origin.getAttribute("#continuity-join-link", "href");
    const room = new URL(link).searchParams.get("room");
    let page = await launchB(link);
    assert.equal(await page.isChecked("#continuity-save"), false);
    assert.deepEqual(await page.evaluate(() => indexedDB.databases()), []);
    await page.check("#continuity-save");
    await page.click("#continuity-join");
    await origin.click("#continuity-approve");
    await page.locator("#continuity-accept:enabled").waitFor();
    cut = Boolean(pendingAt2);
    attempts.length = 0;
    await a.close();
    a = null;
    await page.click("#continuity-accept");
    await page.locator("#continuity-continue:enabled").waitFor();
    if (!pendingAt2) {
      await page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.publication.state === "synced");
      attempts.length = 0;
      cut = true;
    }
    const accepted = await proof(page);
    assert.equal(accepted.retention, "saved");
    assert.equal(accepted.participant.sequence, "2");
    assert.equal(accepted.publication.pending, pendingAt2);
    await b.close();

    // A is gone. No relay read, join link or process memory is available.
    const home = new URL("/ko/", server.url).href;
    requests.length = 0;
    page = await launchB(home);
    await page.click("#continuity-restore");
    await page.locator("#continuity-continue:enabled").waitFor();
    const restored = await proof(page);
    assert.equal(restored.retention, "restored");
    assert.equal(restored.participant.signing_authority, true);
    assert.equal(restored.participant.head_hash, accepted.participant.head_hash);
    assert.equal(restored.participant.organism_id, accepted.participant.organism_id);
    await download(page, source);
    if (mode === "abort") {
      const secondTab = await b.newPage();
      await secondTab.goto(home);
      await readOnly(secondTab);
      await secondTab.close();
      // Interrupt the actual sequence 3 commit. Never use this profile to sign again.
      await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, ...args) {
          if (this.name === "custody" && value.phase === "ready" && value.manifest.sequence === "3") {
            this.transaction.abort();
            return;
          }
          return Reflect.apply(put, this, [value, ...args]);
        };
      });
      await page.click("#continuity-continue");
      await page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.retention === "readonly");
      assert.equal((await proof(page)).participant.sequence, "2");
      assert.equal((await proof(page)).participant.signing_authority, false);
      await b.close();

      page = await launchB(home);
      await readOnly(page);
      console.log("- An aborted IndexedDB commit disabled signing across a restart: PASS");
      return;
    }
    if (mode === "delivered") {
      await b.close();
      page = await launchB(home);
      for (const fault of ["key", "claim", "journal", "head", "outbox", "quorum", "duplicate"]) {
        await fixture(page, "backup");
        await fixture(page, fault);
        const count = requests.length;
        await readOnly(page);
        assert.equal(requests.length, count);
        await fixture(page, "rollback");
        await page.reload();
      }
      for (const fault of ["encoding", "missing"]) {
        await fixture(page, "backup");
        await fixture(page, fault);
        await page.click("#continuity-restore");
        await page.locator("#continuity-continue:enabled").waitFor();
        assert.equal((await proof(page)).file.valid_copies, 2);
        await download(page, source);
        await fixture(page, "rollback");
        await page.reload();
      }
      await fixture(page, "damage");
      await page.reload();
      await page.click("#continuity-restore");
      await page.locator("#continuity-continue:enabled").waitFor();
      assert.equal((await proof(page)).file.valid_copies, 2);
    }
    await page.click("#continuity-continue");
    await page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.progress.continue);
    const advanced = await proof(page);
    assert.equal(advanced.participant.sequence, "3");
    assert.equal(advanced.participant.organism_id, accepted.participant.organism_id);
    assert.notEqual(advanced.participant.state_root, accepted.participant.state_root);
    assert.equal(advanced.publication.pending, pendingAt2 + 1);
    assert.equal(advanced.progress.offline, false);
    await download(page, source);
    await b.close();

    page = await launchB(server.url);
    await page.click("#continuity-restore");
    await page.locator("#continuity-download:visible").waitFor();
    const final = await proof(page);
    assert.equal(final.participant.head_hash, advanced.participant.head_hash);
    assert.equal(final.participant.state_root, advanced.participant.state_root);
    assert.equal(final.publication.pending, pendingAt2 + 1);
    assert.equal(await page.isDisabled("#continuity-continue"), true);
    await download(page, source);
    await verifyOffline(page, advanced.participant, source);
    if (mode === "offline") {
      await fixture(page, "backup");
      await b.close();
      page = await launchB(home);
      await page.clock.setFixedTime(new Date(Date.now() + 25 * 60 * 60 * 1000));
      const before = attempts.length;
      await readOnly(page, source);
      assert.deepEqual(await fixture(page, "expired"), { phase: "expired", key: false, pending: 2 });
      await b.close();
      page = await launchB(home);
      await readOnly(page, source); // Resetting the clock must not restore authority.
      assert.equal(attempts.length, before);
      await fixture(page, "rollback");
      await page.reload();
      await page.click("#continuity-restore");
      await page.locator("#continuity-download:visible").waitFor();
    }
    assert.ok(requests.every(url => url.endsWith("/messages")));
    assert.doesNotMatch(JSON.stringify(final), /private[_-]?key|privateKey|pkcs8|seed[_-]?bytes/iu);
    cut = false;
    await page.waitForFunction(() => globalThis.__MORTALOS_LAB__.publicSnapshot().continuity.publication.state === "synced");
    const sequences = attempts.map(bytes => decodeRelayMessageBytes(bytes).record.envelope.body.sequence);
    const expectedSequences = pendingAt2 ? ["2", "3"] : ["3"];
    assert.deepEqual([...new Set(sequences)], expectedSequences);
    assert.equal(sequences.at(-1), "3");
    for (const seq of expectedSequences) {
      const first = sequences.indexOf(seq);
      if (seq === expectedSequences[0]) assert.ok(first < sequences.lastIndexOf(seq));
      sequences.forEach((value, i) => {
        if (value === seq) assert.deepEqual(attempts[i], attempts[first]);
      });
    }
    for (const bytes of attempts) assert.equal(bytes.includes(source.subarray(0, 48).toString("base64url")), false);
    await verifyPublishedLineage(room, advanced.participant);
    await b.close();

    cut = true;
    const count = requests.length;
    page = await launchB(link);
    await page.click("#continuity-restore");
    await page.locator("#continuity-download:visible").waitFor();
    assert.deepEqual((await proof(page)).publication, { state: "synced", pending: 0 });
    assert.equal(requests.length, count);
    page.once("dialog", dialog => dialog.accept());
    await page.click("#continuity-forget");
    await page.locator("#continuity-forget").waitFor({ state: "hidden" });
    assert.equal((await proof(page)).participant.signing_authority, false);
    await b.close();
    page = await launchB(home);
    await page.waitForLoadState("networkidle");
    assert.equal(await page.isVisible("#continuity-restore"), false);
    assert.equal(await page.isDisabled("#continuity-continue"), true);
    console.log(`- ${mode}: cold restart at 2 and 3, offline Node replay, exact download, ordered delivery and removal: PASS`);
    if (mode === "delivered") console.log("- Key, journal, head, outbox, missing and malformed copy, quorum and duplicate checks: PASS");
    if (mode === "offline") console.log("- Expiry removes the key, preserves both deliveries and allows read-only download: PASS");
  } finally {
    await a?.close();
    await b?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}
