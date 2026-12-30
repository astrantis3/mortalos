import { canonicalBytes, decodeBase64Url, encodeBase64Url, verifyEd25519 } from "../../src/index.mjs";
import { CUSTODY_LIMITS } from "../../src/custody.mjs";
import { createRelayMessage, relayMessageId } from "../../src/transport/protocol.mjs";
import { assertNonExtractableSigningKey, custodianFromPublicKeyBytes } from "../participant/webcrypto-key-store.mjs";
import { createProductContinuity } from "../product-continuity.mjs";

const DATABASE = "mortalos-file-custody-v1";
const STORE = "custody";
const SLOT = "B";
const FORMAT = "mortalos-saved-file/1";
const LIFETIME = 24 * 60 * 60 * 1000;
const subtle = globalThis.crypto.subtle;
const sign = SubtleCrypto.prototype.sign;
const apply = Reflect.apply;

function requireState(condition) {
  if (!condition) throw new Error("FILE_CUSTODY_INVALID");
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// The update is synchronous inside one strict transaction. In particular, an
// acknowledgement racing with the next local commit cannot undo that commit.
async function access(update, countOnly = false) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, update ? "readwrite" : "readonly", { durability: "strict" });
      const store = tx.objectStore(STORE);
      const request = countOnly ? store.count(SLOT) : store.get(SLOT);
      let result;
      tx.onabort = () => reject(tx.error ?? new Error("FILE_CUSTODY_ABORTED"));
      tx.oncomplete = () => resolve(result);
      request.onsuccess = () => {
        try {
          result = request.result;
          if (!update) return;
          const next = update(result);
          if (next === null) store.delete(SLOT);
          else store.put(next, SLOT);
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
    });
  } finally {
    db.close();
  }
}

export function fileCustodySupported() {
  return Boolean(globalThis.indexedDB?.databases && globalThis.navigator?.locks?.request);
}

export function hasSavedFile() {
  if (!fileCustodySupported()) return Promise.resolve(false);
  return indexedDB.databases().then(async (entries) =>
    entries.some(({ name }) => name === DATABASE) && (await access(null, true)) === 1);
}

// A second tab may neither restore the key nor delete the first tab's store.
function acquire() {
  return new Promise((resolve, reject) => {
    navigator.locks.request(DATABASE, { ifAvailable: true }, (lock) => {
      if (!lock) throw new Error("FILE_CUSTODY_BUSY");
      return new Promise((release) => resolve(release));
    }).catch(reject);
  });
}

async function signature(key, bytes) {
  const signed = await apply(sign, subtle, ["Ed25519", key, bytes]);
  return "ed25519:" + encodeBase64Url(new Uint8Array(signed));
}

function publications(api, capsule) {
  return api.evidence(capsule).slice(2).map(record => canonicalBytes(createRelayMessage(record)));
}

function checkDelivery(row) {
  const ids = row.manifest.outbox;
  requireState(Array.isArray(ids) && Array.isArray(row.delivered) && row.delivered.length <= ids.length);
  for (let i = 0; i < row.delivered.length; i++) requireState(row.delivered[i] === ids[i]);
}

// One opt-in successor per browser profile. The only signing interface is
// private to this instance and available only inside a claimed transition.
export function createFileCustody() {
  let release;
  let privateKey;
  let api;
  let custodian;
  let manifest;
  let seal;
  let signing = false;
  let closed = false;
  const journal = [];

  function active() {
    const now = Date.now();
    requireState(!closed && release && privateKey && now < manifest.expires &&
      now >= manifest.expires - LIFETIME);
  }

  function bind() {
    api = createProductContinuity(Object.freeze({
      custodian,
      destroy() { privateKey = null; },
      async sign({ message, tuple }) {
        active();
        requireState(signing && typeof tuple === "string" && tuple.length <= 512 &&
          !journal.some(entry => entry.tuple === tuple) && journal.length < 8 &&
          message instanceof Uint8Array && message.length <= 4096);
        const entry = { tuple, message: encodeBase64Url(message) };
        journal.push(entry);
        entry.signature = await signature(privateKey, message);
        active();
        return { key_id: custodian.key_id, signature: entry.signature };
      }
    }));
  }

  function close() {
    closed = true;
    api?.terminate();
    privateKey = null;
    release?.();
    release = null;
  }

  async function lock() {
    requireState(fileCustodySupported() && !closed && !release);
    release = await acquire();
    if (closed) {
      release();
      throw new Error("FILE_CUSTODY_CLOSED");
    }
  }

  async function prepare(room) {
    await lock();
    if (await hasSavedFile()) throw new Error("FILE_CUSTODY_OCCUPIED");
    const pair = await subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    await assertNonExtractableSigningKey(pair.privateKey);
    custodian = custodianFromPublicKeyBytes(new Uint8Array(await subtle.exportKey("raw", pair.publicKey)));
    privateKey = pair.privateKey;
    manifest = { format: FORMAT, room, custodian, expires: Date.now() + LIFETIME };
    active();
    bind();
    return { custodian };
  }

  async function commit(sequence, file, run) {
    active();
    requireState(!signing);
    const claim = crypto.randomUUID();
    // Reserve the entire signature batch before the first signing call.
    // An interrupted batch has no supported replay path. No second signature
    // can be issued against an ambiguous predecessor after a crash.
    await access(row => {
      active();
      if (sequence === "2") requireState(row === undefined);
      else requireState(row?.phase === "ready" && row.seal === seal && manifest.sequence === "2");
      return { ...row, phase: "signing", claim };
    });
    signing = true;
    let result;
    try {
      result = await run();
    } finally {
      signing = false;
    }
    const checked = api.inspect(result.capsule);
    const messages = publications(api, result.capsule);
    const outbox = messages.map(bytes => relayMessageId(bytes));
    requireState(checked.sequence === sequence && checked.head_hash === result.head_hash &&
      checked.organism_id === file.organism_id && checked.resource_root === file.resource_root &&
      checked.resource_size === file.resource_size && checked.current_custodians.length === 1 &&
      checked.current_custodians[0].key_id === custodian.key_id &&
      messages.length === Number(sequence) - 1 && journal.length === messages.length * 4 &&
      (!manifest.outbox || manifest.outbox.every((id, index) => outbox[index] === id)));
    const next = {
      ...manifest, sequence, journal: structuredClone(journal), outbox,
      file_name: file.file_name, media_type: file.media_type,
      organism_id: checked.organism_id, resource_root: checked.resource_root,
      resource_size: checked.resource_size, head_hash: checked.head_hash, capsule_id: checked.capsule_id
    };
    const nextSeal = await signature(privateKey, canonicalBytes(next));
    active();
    await access(row => {
      active();
      requireState(row?.phase === "signing" && row.claim === claim);
      const saved = {
        phase: "ready", privateKey, manifest: next, seal: nextSeal,
        copies: result.copies, delivered: row.delivered ?? []
      };
      checkDelivery(saved);
      return saved;
    });
    manifest = next;
    seal = nextSeal;
    return result;
  }

  function recoverSaved(copies) {
    requireState(Array.isArray(copies) && copies.length >= CUSTODY_LIMITS.signed_quorum &&
      copies.length <= CUSTODY_LIMITS.signed_copies);
    // Keep every slot, even a hole or a malformed outer encoding. Empty bytes
    // are rejected by the signed-copy verifier without aborting the other slots.
    const bounded = Array.from(copies, copy =>
      typeof copy === "string" && copy.length <= Math.ceil(CUSTODY_LIMITS.copy_bytes * 4 / 3) &&
        decodeBase64Url(copy) !== null ? copy : "");
    return api.recover(bounded, manifest.head_hash, manifest.organism_id);
  }

  async function expire() {
    requireState(release && !closed && typeof seal === "string" && Date.now() >= manifest.expires);
    privateKey = null;
    const previous = await access(current => {
      requireState(current?.phase === "ready" && current.seal === seal);
      // Expire signing only. Keep the signed history, deliveries and file
      // available for read-only recovery until the user explicitly deletes B.
      return { phase: "expired", manifest: current.manifest, seal,
        copies: current.copies, delivered: current.delivered };
    });
    return recoverSaved(previous.copies);
  }

  async function restore(expectedRoom) {
    await lock();
    const row = await access();
    requireState(row?.phase === "ready" || row?.phase === "expired");
    manifest = row.manifest;
    seal = row.seal;
    custodian = manifest.custodian;
    requireState(manifest.format === FORMAT && /^[A-Za-z0-9_-]{22}$/.test(manifest.room) &&
      (!expectedRoom || expectedRoom === manifest.room) &&
      ["2", "3"].includes(manifest.sequence) && Number.isSafeInteger(manifest.expires) &&
      verifyEd25519(custodian.public_key, canonicalBytes(manifest), seal));
    checkDelivery(row);
    requireState(Array.isArray(manifest.journal) && manifest.journal.length === (Number(manifest.sequence) - 1) * 4);
    for (const entry of manifest.journal) {
      requireState(!journal.some(other => other.tuple === entry.tuple) &&
        verifyEd25519(custodian.public_key, decodeBase64Url(entry.message), entry.signature));
      journal.push(entry);
    }
    bind();
    const expired = row.phase === "expired" || Date.now() >= manifest.expires;
    // Every envelope carries the Capsule. Recover from distinct signed copies,
    // then replay the signed evidence before trusting any cached metadata.
    const recovered = expired && row.phase === "ready" ? await expire() : recoverSaved(row.copies);
    const checked = api.inspect(recovered.capsule);
    requireState(checked.sequence === manifest.sequence && checked.capsule_id === manifest.capsule_id &&
      checked.resource_root === manifest.resource_root && checked.resource_size === manifest.resource_size &&
      checked.current_custodians.length === 1 && checked.current_custodians[0].key_id === custodian.key_id &&
      checked.current_custodians[0].public_key === custodian.public_key);
    const messages = publications(api, recovered.capsule);
    requireState(messages.length === manifest.outbox.length &&
      messages.every((bytes, i) => relayMessageId(bytes) === manifest.outbox[i]));
    if (!expired) {
      requireState(manifest.expires - Date.now() <= LIFETIME && Date.now() < manifest.expires);
      await assertNonExtractableSigningKey(row.privateKey);
      // Possession proof is local, domain-separated and never a lineage record.
      const probe = canonicalBytes({ format: "mortalos-local-key-check/1", nonce: crypto.randomUUID() });
      requireState(verifyEd25519(custodian.public_key, probe, await signature(row.privateKey, probe)));
      privateKey = row.privateKey;
      active();
    }
    const file = {
      format: "mortalos-visible-file-continuity/1", file_name: manifest.file_name,
      media_type: manifest.media_type, capsule: recovered.capsule, resource_root: checked.resource_root,
      resource_size: checked.resource_size, sequence: checked.sequence, head_hash: checked.head_hash,
      organism_id: checked.organism_id
    };
    return { room: manifest.room, keyId: expired ? null : custodian.key_id, expired, file, recovered,
      pending: messages.slice(row.delivered.length) };
  }

  async function acknowledge(id) {
    active();
    await access(row => {
      active();
      checkDelivery(row);
      requireState(row.manifest.outbox[row.delivered.length] === id);
      row.delivered.push(id);
      return row;
    });
  }

  return Object.freeze({
    prepare, restore, close, acknowledge, expire,
    get expires() { return manifest?.expires; },
    request(capsule) { return api.handoffRequest(capsule); },
    accept(file, proposal) {
      return commit("2", file, () => api.handoffAccept(file.capsule, proposal));
    },
    recover(copies, head, organism) {
      active();
      return api.recover(copies, head, organism);
    },
    advance(file, recovered) {
      return commit("3", file, () => api.continue(recovered.capsule, recovered.head_hash, recovered.resource));
    },
    async remove() {
      if (!release) await lock();
      await access(() => null);
      close();
    }
  });
}
