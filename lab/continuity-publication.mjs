import { decodeRelayFrame, relayMessageId } from "../src/transport/protocol.mjs";
import { RELAY_RATE_POLICY } from "../src/transport/relay-policy.mjs";

// One B page produces at most two public records: acceptance, then continuation.
// This queue has no signing capability and never stores a file-bearing Capsule.
export function createContinuityPublication(transport, onChange, { acknowledge, synced = false } = {}) {
  const pending = [];
  let state = synced ? "synced" : "idle";
  let request = null;
  let retry = null;
  let closed = false;
  let delay = RELAY_RATE_POLICY.presence_poll_interval_ms;

  async function sendNext() {
    if (closed || request || retry !== null || !pending.length) return;
    const { bytes, id } = pending[0];
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await transport.publish(bytes.slice(), controller.signal);
      if (closed) return;
      if (decodeRelayFrame(response.frame).message_id !== id) {
        throw new Error("Unexpected relay acknowledgement");
      }
      if (acknowledge) await acknowledge(id);
      if (closed) return;
    } catch {
      if (closed) return;
      // The server might already have stored this message. Retry the exact
      // bytes so relay deduplication still works after a lost acknowledgement.
      retry = setTimeout(() => {
        retry = null;
        void sendNext();
      }, delay);
      delay = Math.min(30_000, delay * 2);
      state = "retrying";
      onChange();
      return;
    } finally {
      clearTimeout(timeout);
      request = null;
    }
    pending.shift();
    delay = RELAY_RATE_POLICY.presence_poll_interval_ms;
    state = pending.length ? "pending" : "synced";
    onChange();
    void sendNext();
  }

  return Object.freeze({
    get snapshot() {
      return { pending: pending.length, state };
    },
    enqueue(messageBytes) {
      if (closed) return;
      const bytes = messageBytes.slice();
      pending.push({ bytes, id: relayMessageId(bytes) });
      if (state !== "retrying") state = "pending";
      onChange();
      void sendNext();
    },
    close() {
      closed = true;
      clearTimeout(retry);
      request?.abort();
      pending.length = 0;
    }
  });
}
