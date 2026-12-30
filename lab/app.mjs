import fork from "../test/vectors/fork.json";
import lifecycle from "../test/vectors/lifecycle.json";
import qrcode from "qrcode-generator";
import { canonicalBytes, decodeBase64Url, encodeBase64Url } from "../src/index.mjs";
import {
  createEvidenceBundle,
  importEvidenceBundleBytes,
  LAB_EVIDENCE_MAX_BYTES
} from "./evidence-export.mjs";
import { createTranslator, documentLocale } from "./i18n/index.mjs";
import { staticReplacements } from "./i18n/ko.mjs";
import { BrowserIncubator } from "./live-incubator.mjs";
import { DurableParticipant } from "./participant/durable-participant.mjs";
import { durableStoreExists } from "./storage/durable-store.mjs";
import { createFileCustody, fileCustodySupported, hasSavedFile } from "./storage/file-custody.mjs";
import { createRoomId, HttpRelayTransport } from "./transport/http-relay.mjs";
import { RELAY_RATE_POLICY } from "../src/transport/relay-policy.mjs";
import {
  createRelayMessage,
  createResourcePlacementArtifactMessage,
  decodeRelayFrame,
  openResourcePlacementArtifact
} from "../src/transport/protocol.mjs";
import { runReferenceProof } from "./reference-engine.mjs";
import { installProductContinuityHarness } from "./product-continuity.mjs";
import { createContinuityPublication } from "./continuity-publication.mjs";
import { ProductContinuityEvidenceView } from "./product-continuity-evidence-view.mjs";
import "./p2p-placement.mjs";
import { createFilePilot } from "./transport/file-pilot.mjs";
import { scenarioApiUrl } from "./runtime-endpoints.mjs";
import { createCuratedScenarioProposal, SCENARIO_REQUEST_FORMAT } from "./scenario-contract.mjs";
import { compileScenario, runCompiledScenario } from "./scenario-compiler.mjs";

const byId = (id) => document.getElementById(id);
installProductContinuityHarness();
const productContinuity = globalThis.__MORTALOS_PRODUCT_CONTINUITY__;
const p2pPlacement = globalThis.__MORTALOS_P2P_PLACEMENT__;
let currentLocale = documentLocale();
let t = createTranslator(currentLocale);
const liveStatus = byId("live-status");
const createButton = byId("create-live");
const oneButton = byId("try-one");
const completeButton = byId("complete-quorum");
const replayButton = byId("replay-live");
const nurtureButton = byId("nurture-live");
const retireButton = byId("retire-live");
const exportButton = byId("export-live");
const firstSigner = byId("first-signer");
const secondSigner = byId("second-signer");
const incubator = new BrowserIncubator();
const durableParticipant = new DurableParticipant();
const scenarioClientId = crypto.randomUUID();
byId("public-repository-link").href = ["https:", "", "github.com", "YongHwan2161", "mortalos"].join("/");
let referenceProof = null;
let corpusProof = null;
let lastBundle = null;
let importedProof = null;
let guidedScenario = null;
let deploymentManifestPromise = null;
let turnstileScriptPromise = null;
let turnstileToken = null;
let turnstileWidgetId = null;
let logIndex = 1;
const continuityRoomParameter = new URLSearchParams(globalThis.location.search).get("room");
let continuityJoinMode = new URLSearchParams(globalThis.location.search).get("join") === "1";
let continuityRole = continuityJoinMode ? "B" : "A";
const pilot = new URLSearchParams(location.search).get("pilot") === "1"
  ? createFilePilot(continuityRole) : null;
let reconnecting = false;
let reconnectFailed = false;
let replacementAnswerSeen = false;
let proposalPending = false;
let proposalSent = false;
function newContinuityEndpoint(role) {
  return `${role}-${encodeBase64Url(crypto.getRandomValues(new Uint8Array(8)))}`;
}
let continuityEndpointId = newContinuityEndpoint(continuityRole);
let fileStorageAvailable = fileCustodySupported();
let savedFilePresent = false;
let fileCustody = null;
let fileMode = "session";
let fileExpiryTimer = null;
let continuityParticipant = null;
let continuityTransport = null;
let continuityPublication = null;
let continuityActionPending = false;
let continuityPresenceUnavailable = false;
let continuityUnsubscribe = null;
let continuityPresenceTimer = null;
let continuityRoomId = continuityRoomParameter;
let continuityJoinRequest = null;
let continuityJoinUrl = null;
let continuityPresence = [];
const continuityProcessed = new Set();
const FILE_MAX_BYTES = 128 * 1024;
let continuityFile = null;
let continuityFileMaterial = null;
let continuityFileRecovered = null;
let continuityFileHandoffRequest = null;
let continuityFileProposal = null;
let continuityFileAccepted = null;
let continuityFileContinued = null;
let continuityFileObserved = null;
let continuityFileDownloadUrl = null;
let continuityP2pReady = false;
const continuityFileProgress = {
  selected: false,
  transferred: false,
  handoff: false,
  recovered: false,
  continued: false
};
const continuityProgress = {
  create: false,
  join: false,
  handoff: false,
  stalled: false,
  offline: false,
  continue: false
};

const TURNSTILE_ACTION = "mortalos_gpt_scenario";
const TURNSTILE_HEADER = "x-mortalos-turnstile-token";

function replaceCatalogText(value, nextLocale) {
  const pairs = Object.entries(staticReplacements)
    .map(([english, korean]) => nextLocale === "ko" ? [english, korean] : [korean, english])
    .sort(([left], [right]) => right.length - left.length);
  let result = value;
  for (const [source, target] of pairs) result = result.replaceAll(source, target);
  return result;
}

function applyDocumentLocale(nextLocale, { updateHistory = true } = {}) {
  if (nextLocale === currentLocale) return;
  const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) node.nodeValue = replaceCatalogText(node.nodeValue, nextLocale);
  for (const element of document.querySelectorAll("[aria-label], [title], [placeholder]")) {
    for (const attribute of ["aria-label", "title", "placeholder"]) {
      if (element.hasAttribute(attribute)) {
        element.setAttribute(attribute, replaceCatalogText(element.getAttribute(attribute), nextLocale));
      }
    }
  }
  const description = document.querySelector('meta[name="description"]');
  if (description) description.content = replaceCatalogText(description.content, nextLocale);
  const canonical = document.querySelector('link[rel="canonical"]');
  if (canonical) canonical.href = nextLocale === "ko" ? "https://mortal-os.com/ko/" : "https://mortal-os.com/";
  const switchLink = document.querySelector(".language-switch");
  if (switchLink) {
    switchLink.textContent = nextLocale === "ko" ? "English" : "한국어";
    switchLink.href = nextLocale === "ko" ? "/" : "/ko/";
    switchLink.lang = nextLocale === "ko" ? "en" : "ko";
    switchLink.hreflang = switchLink.lang;
  }
  document.documentElement.lang = nextLocale;
  currentLocale = nextLocale;
  t = createTranslator(nextLocale);
  renderLiveState();
  renderDurableState();
  renderContinuity();
  if (updateHistory) history.pushState(
    null,
    "",
    `${nextLocale === "ko" ? "/ko/" : "/"}${globalThis.location.search}${globalThis.location.hash}`
  );
}

document.querySelector(".language-switch")?.addEventListener("click", (event) => {
  event.preventDefault();
  applyDocumentLocale(currentLocale === "en" ? "ko" : "en");
});

globalThis.addEventListener("popstate", () => {
  applyDocumentLocale(globalThis.location.pathname.startsWith("/ko") ? "ko" : "en", { updateHistory: false });
});

function verdict(result) {
  return result?.code ?? result?.status ?? "unknown";
}

function shorten(value, start = 16, end = 8) {
  if (!value || value.length <= start + end + 1) return value ?? "—";
  return `${value.slice(0, start)}…${value.slice(-end)}`;
}

function encodeCanonicalDocument(value) {
  return encodeBase64Url(canonicalBytes(value));
}

function decodeCanonicalDocument(value) {
  const bytes = decodeBase64Url(value);
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("FILE_CONTINUITY_DOCUMENT: invalid canonical JSON");
  }
  if (encodeCanonicalDocument(parsed) !== value) {
    throw new Error("FILE_CONTINUITY_DOCUMENT: non-canonical JSON");
  }
  return parsed;
}

function continuityArtifactBytes(artifactKind, requestId, value) {
  return canonicalBytes(createResourcePlacementArtifactMessage({
    artifactKind,
    payloadBytes: canonicalBytes(value),
    requestId
  }));
}

function continuityArtifact(opened) {
  return opened.control?.kind === "resource-placement-artifact"
    ? openResourcePlacementArtifact(opened.control)
    : null;
}

function fileRequestId(suffix) {
  if (!continuityRoomId) throw new Error("FILE_CONTINUITY_ROOM: room unavailable");
  return `${suffix}:${continuityRoomId}`;
}

function safeVisibleFileName(value) {
  const sanitized = value.replace(/[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/gu, "_").trim();
  return sanitized.slice(0, 180) || "mortalos-file.bin";
}

function materializeContinuityFile(created, file) {
  return Object.freeze({
    capsule: created.capsule,
    file_name: safeVisibleFileName(file.name),
    media_type: file.type.slice(0, 120) || "application/octet-stream",
    format: "mortalos-visible-file-continuity/1",
    head_hash: created.head_hash,
    organism_id: created.organism_id,
    resource_root: created.resource_root,
    resource_size: created.resource_size,
    sequence: created.sequence
  });
}

function activeContinuityFileLineage() {
  const active = continuityFileContinued ?? continuityFileAccepted ?? continuityFileObserved ?? continuityFileMaterial;
  return active ? {
    head_hash: active.head_hash,
    organism_id: active.organism_id,
    sequence: active.sequence
  } : null;
}

function validateContinuityFileMaterial(value) {
  const expected = [
    "capsule", "file_name", "format", "head_hash", "media_type",
    "organism_id", "resource_root", "resource_size", "sequence"
  ];
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).sort().join("|") !== expected.sort().join("|") ||
    value.format !== "mortalos-visible-file-continuity/1" ||
    typeof value.file_name !== "string" || value.file_name !== safeVisibleFileName(value.file_name) ||
    typeof value.media_type !== "string" || value.media_type.length < 1 || value.media_type.length > 120 ||
    !Number.isSafeInteger(value.resource_size) || value.resource_size < 1 || value.resource_size > FILE_MAX_BYTES
  ) throw new Error("FILE_CONTINUITY_MATERIAL: invalid or out of bounds");
  return value;
}

function startFileTask(task) {
  const round = pilot?.round;
  task.catch(error => {
    if (round === pilot?.round && !continuityProgress.offline) renderContinuityFailure(error);
  });
}

function setStatus(element, text, state = "neutral") {
  element.textContent = text;
  element.className = `status ${state}`;
  element.dataset.state = state;
}

function log(message) {
  const entry = document.createElement("li");
  entry.textContent = `${String(logIndex).padStart(2, "0")} · ${message}`;
  logIndex += 1;
  byId("event-log").append(entry);
}

function buttonBusy(button, busy, busyText) {
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = busyText;
    button.disabled = true;
  } else {
    button.textContent = button.dataset.label || button.textContent;
    delete button.dataset.label;
  }
}

function continuityTimeline() {
  const order = ["create", "join", "handoff", "offline", "continue"];
  const firstPending = continuityProgress.continue ? null : order.find((name) => !continuityProgress[name]);
  for (const step of order) {
    byId(`continuity-step-${step}`).dataset.state = continuityProgress.stalled && step === "handoff"
      ? "stalled"
      : continuityProgress[step]
      ? "complete"
      : step === firstPending
        ? "active"
        : "pending";
  }
}

function renderJoinQr(value) {
  const container = byId("continuity-qr");
  container.replaceChildren();
  if (!value) return;
  const code = qrcode(0, "M");
  code.addData(value, "Byte");
  code.make();
  const modules = code.getModuleCount();
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", `-4 -4 ${modules + 8} ${modules + 8}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  const background = document.createElementNS(namespace, "rect");
  background.setAttribute("fill", "#f7fff0");
  background.setAttribute("height", String(modules + 8));
  background.setAttribute("width", String(modules + 8));
  background.setAttribute("x", "-4");
  background.setAttribute("y", "-4");
  const path = document.createElementNS(namespace, "path");
  const commands = [];
  for (let row = 0; row < modules; row += 1) {
    for (let column = 0; column < modules; column += 1) {
      if (code.isDark(row, column)) commands.push(`M${column} ${row}h1v1h-1z`);
    }
  }
  path.setAttribute("d", commands.join(""));
  path.setAttribute("fill", "#07110e");
  svg.append(background, path);
  container.append(svg);
}

function continuityHealth() {
  if (fileMode === "readonly") return t("continuityReadOnly");
  if (fileMode === "restored") return t("continuityLocalB");
  if (!continuityProgress.create) return t("continuityHealthReady");
  if (continuityProgress.stalled) return t("continuityHealthStalled");
  if (continuityProgress.offline) return t("continuityHealthAOffline");
  if (continuityProgress.handoff) return t("continuityHealthMoved");
  if (continuityProgress.join) return t("continuityHealthBothOnline");
  return t("continuityHealthAOnline");
}

function renderContinuityFailure(error) {
  if (pilot) {
    if (reconnecting) reconnectFailed = true;
    const code = /^(WEBRTC_(OPEN_TIMEOUT|ICE_TIMEOUT|CONNECTION_CLOSED|ROUTE_UNAVAILABLE))$/u.test(error?.code)
      ? error.code : "FILE_PILOT_FAILED";
    error = new Error(code);
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error?.code === "string"
    ? error.code
    : message.match(/\b(?:E|R1|RELAY)_[A-Z0-9_]+\b/)?.[0] ?? "continuity_failed";
  byId("continuity-error-code").textContent = `${code} · ${message}`;
  byId("continuity-error-details").hidden = false;
  renderContinuity(t("continuityFailed"), "reject");
}

function renderPublication() {
  const state = continuityPublication?.snapshot.state;
  const info = byId("continuity-publication");
  info.hidden = !state || state === "idle";
  if (!info.hidden) {
    const message = state === "synced" ? t("continuityPublicationSynced")
      : fileCustody && state === "retrying" ? t("continuitySavedRetrying")
      : fileCustody ? t("continuitySavedSending")
      : state === "retrying" ? t("continuityPublicationRetrying")
        : t("continuityPublicationPending");
    if (info.textContent !== message) info.textContent = message;
  }
  byId("continuity-relay").textContent = fileMode === "restored" && (!state || state === "synced")
    ? t("continuityRelayIdle") : !continuityTransport ? t("continuityRelayDisconnected")
    : continuityPresenceUnavailable || state === "retrying" ? t("continuityRelayUnavailable")
      : t("continuityRelayConnected");
}

function canAcceptFile() {
  return continuityRole === "B" && !reconnecting && fileMode !== "readonly" && !continuityActionPending && !continuityProgress.handoff &&
    Boolean(continuityFileProposal && continuityFileRecovered);
}

function canContinueFile() {
  // Presence is only a demonstration of A's absence. B's verified local
  // acceptance and current signing authority are what permit continuation.
  if (continuityRole !== "B" || continuityActionPending || continuityProgress.continue ||
      !continuityFileProgress.handoff || !continuityFileAccepted) return false;
  const state = continuityParticipant.publicState;
  return state.signing_authority && state.sequence === "2" &&
    state.organism_id === continuityFileAccepted.organism_id &&
    state.head_hash === continuityFileAccepted.head_hash;
}

function renderContinuity(message = null, stateKind = "neutral") {
  const state = continuityParticipant?.publicState ?? null;
  const fileMaterial = continuityFileMaterial;
  byId("continuity-role").textContent = continuityRole === "A" ? t("continuityRoleA") : t("continuityRoleB");
  byId("continuity-identity").textContent = state?.organism_id ? shorten(state.organism_id, 20, 10) : t("continuityNoIdentity");
  byId("continuity-identity").title = state?.organism_id ?? "";
  byId("continuity-sequence").textContent = state?.sequence ?? "—";
  byId("continuity-state").textContent = t("pulseCount", { count: state?.pulse_count ?? 0 });
  byId("continuity-quorum").textContent = t("continuityQuorum");
  byId("continuity-custody").textContent = fileMode === "readonly" ? t("continuityReadOnly") : state?.signing_authority
    ? continuityRole === "A" ? t("continuityCustodyA") : t("continuityCustodyB")
    : continuityProgress.handoff ? t("continuityCustodyMoved") : t("continuityCustodyNone");
  renderPublication();
  byId("continuity-health").textContent = continuityHealth();
  byId("continuity-full-identity").textContent = state?.organism_id ?? "—";
  byId("continuity-head").textContent = state?.head_hash ?? "—";
  byId("continuity-state-root").textContent = state?.state_root ?? "—";
  byId("continuity-file-label").hidden = continuityJoinMode;
  byId("continuity-file-name").textContent = fileMaterial
    ? `${fileMaterial.file_name} · ${fileMaterial.resource_size.toLocaleString()} bytes`
    : continuityFile
      ? `${continuityFile.name} · ${continuityFile.size.toLocaleString()} bytes`
      : t("continuityFileNone");
  const restoredFile = fileMode === "restored" || (fileMode === "readonly" && continuityFileRecovered?.valid_copies);
  byId("continuity-file-proof").textContent = restoredFile ? t("continuityRestored") : continuityFileProgress.continued
    ? t("continuityFileContinued")
    : continuityFileProgress.recovered
      ? t("continuityFileRecovered")
      : continuityFileProgress.transferred
        ? t("continuityFileTransferred")
        : continuityFileProgress.selected
          ? t("continuityFileSelected")
          : continuityJoinMode ? t("continuityFileWaiting") : t("continuityFileLocal");
  byId("continuity-file-integrity").textContent = restoredFile
    ? t("continuityVerifiedCopies", { count: continuityFileRecovered.valid_copies })
    : continuityFileProgress.continued
    ? t("continuityFileExact")
    : continuityFileProgress.recovered
      ? t("continuityFileQuorum")
      : fileMaterial?.resource_root ? shorten(fileMaterial.resource_root, 12, 7) : t("continuityFileAwaiting");
  byId("continuity-file-integrity").title = fileMaterial?.resource_root ?? "";
  const paths = pilot?.routes.map(route => route.path_class).join(" → ");
  byId("continuity-byte-path").textContent = paths ? "WebRTC · " + paths : continuityP2pReady
    ? t("continuityFileDirect")
    : t("continuityFileLocalOnly");
  byId("continuity-stage").textContent = fileMode === "readonly" ? t("continuityReadOnly") : continuityProgress.continue
    ? t("continuityStageContinued")
    : continuityProgress.stalled
      ? t("continuityStageStalled")
    : continuityProgress.offline
      ? t("continuityStageOffline")
      : continuityProgress.handoff
        ? t("continuityStageHandoff")
        : continuityProgress.join
          ? t("continuityStageJoined")
          : continuityProgress.create
            ? t("continuityStageCreated")
            : continuityJoinMode
              ? t("continuityStageJoinReady")
              : t("continuityStageReady");
  if (state?.organism_id) {
    const seed = decodeBase64Url(state.organism_id.split(":")[1]);
    const hue = seed ? (seed[0] * 256 + seed[1]) % 360 : 165;
    byId("continuity-avatar").style.setProperty("--avatar-color", `hsl(${hue} 82% 68%)`);
    byId("continuity-avatar").style.setProperty("--avatar-glow", `${0.8 + (state.pulse_count ?? 0) * 0.12}rem`);
  }
  byId("continuity-create").hidden = continuityJoinMode;
  byId("continuity-join").hidden = !continuityJoinMode;
  const busy = continuityActionPending || Boolean(continuityParticipant);
  const canSave = fileStorageAvailable && !savedFilePresent;
  byId("continuity-save-option").hidden = !continuityJoinMode || busy || !canSave;
  byId("continuity-save").disabled = busy || !canSave;
  byId("continuity-restore").hidden = !savedFilePresent || Boolean(continuityParticipant);
  byId("continuity-restore").disabled = busy;
  byId("continuity-forget").hidden = !savedFilePresent || (Boolean(continuityParticipant) && fileMode === "session");
  byId("continuity-forget").disabled = continuityActionPending;
  const retention = byId("continuity-retention");
  retention.hidden = !continuityJoinMode && !savedFilePresent && fileMode === "session";
  retention.textContent = fileMode === "readonly" ? t("continuityReadOnly")
    : fileMode === "saved" || fileMode === "restored" ? t("continuitySaved")
    : savedFilePresent && !busy ? t("continuityExisting") : t("continuitySession");
  byId("continuity-create").disabled = busy || fileMode === "readonly" || !continuityFile;
  byId("continuity-join").disabled = busy || fileMode === "readonly" || !/^[A-Za-z0-9_-]{22}$/.test(continuityRoomId ?? "");
  const eligible = continuityRole === "A" && continuityFileHandoffRequest &&
    !continuityProgress.handoff && !proposalPending && !proposalSent && !reconnecting;
  byId("continuity-approve").disabled = !eligible;
  byId("continuity-reconnect").hidden = !(eligible && pilot?.round === 1 && !continuityFileProposal &&
    paths !== "relay");
  byId("continuity-reconnect").textContent = t("continuityReconnect");
  const exportable = pilot && paths && (continuityRole === "A"
    ? continuityProgress.offline && continuityProgress.handoff : continuityFileProgress.continued);
  byId("continuity-private-export").hidden = !exportable;
  byId("continuity-private-export").textContent = t("continuityPrivateExport");
  byId("continuity-network").hidden = !pilot;
  byId("continuity-network").textContent = t(reconnectFailed ? "continuityReconnectFailed" :
    reconnecting ? "continuityReconnecting" : "continuityPilot");
  byId("continuity-accept").disabled = !canAcceptFile();
  const continueButton = byId("continuity-continue");
  continueButton.disabled = !canContinueFile();
  continueButton.className = continueButton.disabled ? "button" : "button primary";
  byId("continuity-remove-a").disabled = continuityRole !== "A" || !continuityProgress.handoff || continuityProgress.offline;
  byId("continuity-join-panel").hidden = !continuityJoinUrl;
  if (continuityJoinUrl) {
    byId("continuity-join-link").href = continuityJoinUrl;
    byId("continuity-join-link").textContent = t("continuityJoinLinkReady");
    renderJoinQr(continuityJoinUrl);
  }
  continuityTimeline();
  if (message) {
    if (stateKind !== "reject") {
      byId("continuity-error-details").hidden = true;
      byId("continuity-error-code").textContent = "—";
    }
    setStatus(byId("continuity-status"), message, stateKind);
  }
}

function relayRecordBytes(record) {
  return canonicalBytes(createRelayMessage(record));
}

function publishHandoffRequest() {
  return p2pPlacement.publishArtifact(
    "continuity-handoff-request",
    fileRequestId("file-handoff-request"),
    encodeCanonicalDocument(continuityFileHandoffRequest)
  );
}

function publishFileMaterial() {
  return p2pPlacement.publishResource(
    encodeCanonicalDocument(continuityFileMaterial),
    fileRequestId("file-material")
  );
}

async function waitForFileHandoffRequest() {
  const received = await p2pPlacement.waitArtifact(
    "continuity-handoff-request",
    fileRequestId("file-handoff-request"),
    600_000
  );
  if (reconnecting) {
    // Require the request previously received over the first channel before
    // releasing the same file on the replacement. No second signing request.
    if (encodeCanonicalDocument(continuityFileHandoffRequest) !==
        encodeCanonicalDocument(received.payload)) throw new Error("FILE_REQUEST_CHANGED");
    await publishFileMaterial();
  }
  continuityFileHandoffRequest = received.payload;
  reconnecting = false;
  continuityJoinRequest = continuityFileHandoffRequest;
  continuityFileProgress.transferred = true;
  continuityProgress.join = true;
  renderContinuity(t("continuityFileRequestObserved"), "busy");
}

async function waitForFileHandoffProposal() {
  const round = pilot?.round;
  const received = await p2pPlacement.waitArtifact(
    "continuity-handoff-proposal",
    fileRequestId("file-handoff-proposal"),
    600_000
  );
  if (round !== pilot?.round) return;
  continuityFileProposal = received.payload;
  continuityProgress.stalled = false;
  renderContinuity(t("continuityFileProposalObserved"), "busy");
}

async function completeFileOffer(answerSignal) {
  if (continuityP2pReady) return;
  pilot?.bindPeer(answerSignal);
  await p2pPlacement.completeAnswer(answerSignal);
  if (pilot) await pilot.sample(p2pPlacement);
  continuityP2pReady = true;
  if (!reconnecting) await publishFileMaterial();
  startFileTask(waitForFileHandoffRequest());
  renderContinuity(t("continuityFileDirectReady"), "busy");
}

async function recoverTransferredFile() {
  const received = await p2pPlacement.recoverResource(fileRequestId("file-material"), 120_000);
  if (reconnecting && received.resource_base64url !== encodeCanonicalDocument(continuityFileMaterial)) {
    throw new Error("FILE_RECONNECT_MISMATCH");
  }
  continuityFileMaterial = validateContinuityFileMaterial(
    decodeCanonicalDocument(received.resource_base64url)
  );
  const inspected = productContinuity.inspect(continuityFileMaterial.capsule);
  if (
    inspected.resource_root !== continuityFileMaterial.resource_root ||
    inspected.resource_size !== continuityFileMaterial.resource_size ||
    inspected.head_hash !== continuityFileMaterial.head_hash ||
    inspected.organism_id !== continuityFileMaterial.organism_id
  ) throw new Error("FILE_CONTINUITY_RECOVERY: initial transfer mismatch");
  if (
    inspected.organism_id !== continuityParticipant?.publicState.organism_id ||
    inspected.head_hash !== continuityParticipant?.publicState.head_hash ||
    inspected.sequence !== continuityParticipant?.publicState.sequence
  ) throw new Error("FILE_CONTINUITY_RECOVERY: public evidence mismatch");
  continuityFileRecovered = Object.freeze({ capsule: continuityFileMaterial.capsule });
  continuityFileHandoffRequest ??= fileCustody
    ? await fileCustody.request(continuityFileMaterial.capsule)
    : await productContinuity.handoffRequest(continuityFileMaterial.capsule);
  continuityJoinRequest = continuityFileHandoffRequest;
  if (!reconnecting) await publishHandoffRequest();
  continuityFileProgress.transferred = true;
  reconnecting = false;
  startFileTask(waitForFileHandoffProposal());
  renderContinuity(t("continuityFileTransferred"), "accept");
}

// A single replacement is allowed after B's verified transfer and before A signs.
// Re-send identical material and B's existing request over a new ordered channel.
byId("continuity-reconnect").addEventListener("click", async () => {
  if (!pilot || byId("continuity-reconnect").hidden || reconnecting || proposalPending ||
      continuityFileProposal || pilot.round !== 1 || continuityRole !== "A") return;
  reconnecting = true;
  continuityP2pReady = false;
  renderContinuity(t("continuityReconnecting"), "busy");
  try {
    p2pPlacement.closeTransport();
    const { ice } = await pilot.begin(continuityRoomId);
    const signal = await p2pPlacement.startOffer(continuityEndpointId, ice);
    await continuityTransport.publish(continuityArtifactBytes(
      "webrtc-offer", fileRequestId("webrtc-2"), { format: "mortalos-webrtc-relay-signal/1", signal }
    ));
  } catch (error) {
    renderContinuityFailure(error);
  }
});

async function replaceFileChannel(artifact) {
  if (pilot.round !== 1 || continuityFileProposal || continuityProgress.handoff ||
      !continuityFileHandoffRequest || continuityActionPending || fileMode === "readonly" ||
      pilot.routes[0]?.path_class === "relay") return;
  reconnecting = true;
  continuityP2pReady = false;
  renderContinuity(t("continuityReconnecting"), "busy");
  const { ice } = await pilot.begin(continuityRoomId);
  pilot.bindPeer(artifact.payload.signal);
  const signal = await p2pPlacement.acceptOffer(continuityEndpointId, artifact.payload.signal, ice);
  await continuityTransport.publish(continuityArtifactBytes(
    "webrtc-answer", fileRequestId("webrtc-2"), { format: "mortalos-webrtc-relay-signal/1", signal }
  ));
  await p2pPlacement.ready();
  await pilot.sample(p2pPlacement);
  continuityP2pReady = true;
  await publishHandoffRequest();
  await recoverTransferredFile();
}

byId("continuity-private-export").addEventListener("click", () => {
  if (!byId("continuity-private-export").hidden) {
    pilot.download(continuityFileAccepted, continuityFileRecovered, continuityFileContinued);
  }
});

async function observeContinuityFrame(frame) {
  const opened = decodeRelayFrame(frame);
  if (continuityProcessed.has(opened.message_id)) return;
  const artifact = continuityArtifact(opened);
  if (pilot && artifact?.request_id === fileRequestId("webrtc-2")) {
    continuityProcessed.add(opened.message_id);
    if (artifact.payload.format !== "mortalos-webrtc-relay-signal/1") return;
    if (continuityRole === "B" && artifact.artifact_kind === "webrtc-offer") {
      startFileTask(replaceFileChannel(artifact));
    } else if (continuityRole === "A" && artifact.artifact_kind === "webrtc-answer" &&
               pilot.round === 2 && reconnecting && !replacementAnswerSeen) {
      replacementAnswerSeen = true;
      startFileTask(completeFileOffer(artifact.payload.signal));
    }
    return;
  }
  if (
    artifact?.artifact_kind === "webrtc-answer" &&
    artifact.request_id === fileRequestId("webrtc") &&
    continuityRole === "A"
  ) {
    if (!pilot || pilot.round === 1) await completeFileOffer(artifact.payload.signal);
  } else if (opened.record?.envelope?.kind === "mortalos.pulse" && continuityParticipant) {
    const currentSequence = BigInt(continuityParticipant.publicState.sequence ?? "0");
    const incomingSequence = BigInt(opened.record.envelope.body.sequence);
    if (incomingSequence > currentSequence) {
      continuityParticipant.appendEvidence(opened.record);
      continuityFileObserved = Object.freeze({
        head_hash: continuityParticipant.publicState.head_hash,
        organism_id: continuityParticipant.publicState.organism_id,
        sequence: continuityParticipant.publicState.sequence
      });
      if (opened.record.envelope.body.event.kind === "membership-change") {
        continuityProgress.handoff = true;
        renderContinuity(t("continuityHandoffAccepted"), "accept");
      } else if (opened.record.envelope.body.event.kind === "state-transition") {
        continuityProgress.continue = true;
        renderContinuity(t("continuityContinued"), "accept");
      }
    }
  }
  continuityProcessed.add(opened.message_id);
}

function startContinuitySubscription(startAfter = 0) {
  continuityUnsubscribe?.();
  const transport = continuityTransport;
  continuityUnsubscribe = transport.subscribe(observeContinuityFrame, { startAfter });
  if (!continuityPresenceTimer) {
    continuityPresenceTimer = setInterval(async () => {
      try {
        const presence = await transport.presence();
        if (transport !== continuityTransport) return;
        continuityPresence = presence;
        continuityPresenceUnavailable = false;
      } catch {
        if (transport !== continuityTransport) return;
        continuityPresenceUnavailable = true;
        renderPublication();
        return;
      }
      renderPublication();
      const originPresent = continuityPresence.some((endpoint) => endpoint.startsWith("A-"));
      if (continuityRole === "B" && continuityProgress.join && !originPresent) {
        if (continuityProgress.handoff && !continuityProgress.offline) {
          continuityProgress.offline = true;
          renderContinuity(continuityProgress.continue ? null : t("continuityOriginOffline"), "accept");
        } else if (!continuityProgress.handoff && !continuityFileProposal && !continuityProgress.stalled) {
          continuityProgress.stalled = true;
          renderContinuity(t("continuityOriginLostBeforeHandoff"), "reject");
        }
      }
    }, RELAY_RATE_POLICY.presence_poll_interval_ms);
  }
}

function showFileDownload(recovered) {
  if (continuityFileDownloadUrl) URL.revokeObjectURL(continuityFileDownloadUrl);
  continuityFileDownloadUrl = URL.createObjectURL(new Blob(
    [decodeBase64Url(recovered.resource)], { type: continuityFileMaterial.media_type }
  ));
  const download = byId("continuity-download");
  download.href = continuityFileDownloadUrl;
  download.download = continuityFileMaterial.file_name;
  download.hidden = false;
}

function fileReadOnly(message) {
  clearTimeout(fileExpiryTimer);
  continuityPublication?.close();
  continuityPublication = null;
  continuityUnsubscribe?.();
  continuityTransport?.close();
  continuityTransport = null;
  if (continuityPresenceTimer) clearInterval(continuityPresenceTimer);
  continuityPresenceTimer = null;
  fileCustody?.close();
  fileCustody = null;
  continuityParticipant?.removeAuthority();
  fileMode = "readonly";
  renderContinuity(t(message), "reject");
}

function armFileExpiry() {
  clearTimeout(fileExpiryTimer);
  const session = fileCustody;
  fileExpiryTimer = setTimeout(async () => {
    try {
      const recovered = await session.expire();
      if (session === fileCustody) {
        continuityFileRecovered = recovered;
        continuityFileProgress.recovered = true;
        showFileDownload(recovered);
      }
    } catch {
      // Losing access to storage must also disable signing in the current tab.
    } finally {
      if (session === fileCustody) fileReadOnly("continuityFileExpired");
    }
  }, Math.max(0, fileCustody.expires - Date.now()));
}

function startPublication(synced = false) {
  continuityPublication = createContinuityPublication(continuityTransport, renderPublication, {
    acknowledge: fileCustody?.acknowledge, synced
  });
}

async function checkSavedFile() {
  try {
    savedFilePresent = await hasSavedFile();
  } catch {
    fileStorageAvailable = false;
  }
  renderContinuity();
}

byId("continuity-restore").addEventListener("click", async () => {
  if (continuityActionPending || continuityParticipant || !savedFilePresent) return;
  continuityActionPending = true;
  renderContinuity(t("continuityRestoring"), "busy");
  try {
    fileCustody = createFileCustody();
    const restored = await fileCustody.restore(continuityRoomParameter);
    const file = validateContinuityFileMaterial(restored.file);
    const endpoint = newContinuityEndpoint("B");
    const viewer = new ProductContinuityEvidenceView(
      endpoint, productContinuity.evidence(file.capsule), restored.keyId
    );
    const current = viewer.publicState;
    if (current.signing_authority !== !restored.expired || current.head_hash !== file.head_hash ||
        current.sequence !== file.sequence || current.organism_id !== file.organism_id) {
      throw new Error("FILE_CUSTODY_EVIDENCE");
    }
    const transport = restored.expired ? null : new HttpRelayTransport({ endpointId: endpoint, roomId: restored.room });
    continuityJoinMode = true;
    continuityRole = "B";
    continuityEndpointId = endpoint;
    continuityRoomId = restored.room;
    continuityParticipant = viewer;
    continuityTransport = transport;
    continuityFileMaterial = file;
    continuityFileRecovered = restored.recovered;
    const continued = file.sequence === "3";
    if (continued) continuityFileContinued = file;
    else continuityFileAccepted = file;
    Object.assign(continuityFileProgress, { transferred: true, handoff: true, recovered: true, continued });
    Object.assign(continuityProgress, { create: true, join: true, handoff: true, continue: continued });
    showFileDownload(restored.recovered);
    if (restored.expired) {
      fileReadOnly("continuityFileExpired");
      return;
    }
    fileMode = "restored";
    armFileExpiry();
    startPublication(restored.pending.length === 0);
    for (const bytes of restored.pending) continuityPublication.enqueue(bytes);
    renderContinuity(t("continuityRestored"), "accept");
  } catch (error) {
    fileReadOnly(error.message === "FILE_CUSTODY_BUSY" ? "continuityFileBusy" : "continuityFileReadOnly");
  } finally {
    continuityActionPending = false;
    renderContinuity();
  }
});

byId("continuity-forget").addEventListener("click", async () => {
  if (continuityActionPending || !savedFilePresent || !confirm(t("continuityForgetConfirm"))) return;
  continuityActionPending = true;
  renderContinuity();
  try {
    const session = fileCustody ?? createFileCustody();
    try {
      await session.remove();
    } finally {
      session.close();
    }
    savedFilePresent = false;
    if (continuityFileDownloadUrl) URL.revokeObjectURL(continuityFileDownloadUrl);
    continuityFileDownloadUrl = null;
    byId("continuity-download").removeAttribute("href");
    byId("continuity-download").hidden = true;
    continuityFileAccepted = continuityFileContinued = continuityFileRecovered = continuityFileMaterial = null;
    Object.assign(continuityFileProgress, { transferred: false, handoff: false, recovered: false, continued: false });
    fileReadOnly("continuityFileRemoved");
  } catch (error) {
    fileReadOnly(error.message === "FILE_CUSTODY_BUSY" ? "continuityFileBusy" : "continuityForgetFailed");
  } finally {
    continuityActionPending = false;
    renderContinuity();
  }
});

byId("continuity-file").addEventListener("change", (event) => {
  const [file] = event.currentTarget.files ?? [];
  if (!file) {
    continuityFile = null;
    continuityFileProgress.selected = false;
  } else if (file.size < 1 || file.size > FILE_MAX_BYTES) {
    event.currentTarget.value = "";
    continuityFile = null;
    continuityFileProgress.selected = false;
    renderContinuityFailure(new Error("FILE_CONTINUITY_SIZE: select 1 to 131072 bytes"));
    return;
  } else {
    continuityFile = file;
    continuityFileProgress.selected = true;
    renderContinuity(t("continuityFileSelected"), "accept");
  }
  renderContinuity();
});

byId("continuity-create").addEventListener("click", async () => {
  if (continuityActionPending || continuityParticipant) return;
  continuityActionPending = true;
  const button = byId("continuity-create");
  buttonBusy(button, true, t("continuityCreating"));
  renderContinuity();
  try {
    if (!continuityFile) throw new Error("FILE_CONTINUITY_FILE: select a bounded file first");
    continuityRoomId = createRoomId();
    const ticket = await pilot?.begin(continuityRoomId);
    const originAuthority = await productContinuity.initialize();
    const created = await productContinuity.createFromFile(continuityFile, ticket?.nonce);
    pilot?.rememberCreation(created);
    continuityFileMaterial = materializeContinuityFile(created, continuityFile);
    await p2pPlacement.initialize("consumer");
    const directOffer = await p2pPlacement.startOffer(continuityEndpointId, ticket?.ice);
    const evidence = productContinuity.evidence(continuityFileMaterial.capsule);
    continuityParticipant = new ProductContinuityEvidenceView(
      continuityEndpointId,
      evidence,
      originAuthority.custodian.key_id
    );
    continuityTransport = new HttpRelayTransport({ endpointId: continuityEndpointId, roomId: continuityRoomId });
    for (const record of evidence) {
      const published = await continuityTransport.publish(relayRecordBytes(record));
      continuityProcessed.add(published.frame.message_id);
    }
    const offered = await continuityTransport.publish(continuityArtifactBytes(
      "webrtc-offer",
      fileRequestId("webrtc"),
      { format: "mortalos-webrtc-relay-signal/1", signal: directOffer }
    ));
    continuityProcessed.add(offered.frame.message_id);
    await continuityTransport.touchPresence();
    startContinuitySubscription();
    const join = new URL(currentLocale === "ko" ? "/ko/" : "/", globalThis.location.origin);
    join.searchParams.set("room", continuityRoomId);
    join.searchParams.set("join", "1");
    if (pilot) join.searchParams.set("pilot", "1");
    join.hash = "continuity-proof";
    continuityJoinUrl = join.href;
    continuityProgress.create = true;
    renderContinuity(t("continuityCreated"), "accept");
  } catch (error) {
    renderContinuityFailure(error);
  } finally {
    continuityActionPending = false;
    buttonBusy(button, false);
    renderContinuity();
  }
});

byId("continuity-join").addEventListener("click", async () => {
  if (continuityActionPending || continuityParticipant) return;
  const save = byId("continuity-save").checked && !byId("continuity-save").disabled;
  continuityActionPending = true;
  const button = byId("continuity-join");
  buttonBusy(button, true, t("continuityJoining"));
  renderContinuity();
  try {
    continuityTransport = new HttpRelayTransport({ endpointId: continuityEndpointId, roomId: continuityRoomId });
    const frames = await continuityTransport.fetchRange(0);
    const openedFrames = frames.map(decodeRelayFrame);
    const publicRecords = openedFrames
      .filter((opened) => opened.record)
      .map((opened) => opened.record);
    const genesisFrame = openedFrames.find((opened) => opened.record?.envelope?.kind === "mortalos.genesis");
    if (!genesisFrame) throw new Error("room has no canonical Genesis evidence");
    const offerArtifact = openedFrames.map(continuityArtifact).find((artifact) =>
      artifact?.artifact_kind === "webrtc-offer" && artifact.request_id === fileRequestId("webrtc"));
    if (!offerArtifact || offerArtifact.payload.format !== "mortalos-webrtc-relay-signal/1") {
      throw new Error("FILE_CONTINUITY_SIGNAL: bounded WebRTC offer unavailable");
    }
    const ticket = await pilot?.begin(continuityRoomId);
    pilot?.bindPeer(offerArtifact.payload.signal);
    if (save) fileCustody = createFileCustody();
    const successorAuthority = fileCustody
      ? await fileCustody.prepare(continuityRoomId) : await productContinuity.initialize();
    await p2pPlacement.initialize("provider");
    const directAnswer = await p2pPlacement.acceptOffer(continuityEndpointId, offerArtifact.payload.signal, ticket?.ice);
    continuityParticipant = new ProductContinuityEvidenceView(
      continuityEndpointId,
      publicRecords,
      successorAuthority.custodian.key_id
    );
    for (const opened of openedFrames) continuityProcessed.add(opened.message_id);
    const answered = await continuityTransport.publish(continuityArtifactBytes(
      "webrtc-answer",
      fileRequestId("webrtc"),
      { format: "mortalos-webrtc-relay-signal/1", signal: directAnswer }
    ));
    continuityProcessed.add(answered.frame.message_id);
    await p2pPlacement.ready();
    if (pilot) await pilot.sample(p2pPlacement);
    continuityP2pReady = true;
    await recoverTransferredFile();
    startPublication();
    // subscribe() refreshes presence. Once the file is here, an unavailable
    // relay must not prevent B from using a proposal delivered over WebRTC.
    startContinuitySubscription();
    continuityProgress.create = true;
    continuityProgress.join = true;
    renderContinuity(t("continuityJoined"), "accept");
  } catch (error) {
    if (fileCustody) fileReadOnly("continuityFileReadOnly");
    else renderContinuityFailure(error);
  } finally {
    continuityActionPending = false;
    buttonBusy(button, false);
    renderContinuity();
  }
});

byId("continuity-approve").addEventListener("click", async () => {
  if (byId("continuity-approve").disabled || proposalPending || proposalSent || reconnecting) return;
  proposalPending = true;
  renderContinuity();
  try {
    continuityFileProposal ??= await productContinuity.handoffPropose(
      continuityFileMaterial.capsule,
      continuityFileHandoffRequest
    );
    await p2pPlacement.publishArtifact(
      "continuity-handoff-proposal",
      fileRequestId("file-handoff-proposal"),
      encodeCanonicalDocument(continuityFileProposal)
    );
    proposalSent = true;
    renderContinuity(t("continuityProposalSent"), "busy");
  } catch (error) {
    renderContinuityFailure(error);
  } finally {
    proposalPending = false;
    renderContinuity();
  }
});

byId("continuity-accept").addEventListener("click", async () => {
  if (!canAcceptFile()) return;
  continuityActionPending = true;
  renderContinuity();
  try {
    const accepted = fileCustody
      ? await fileCustody.accept(continuityFileMaterial, continuityFileProposal)
      : await productContinuity.handoffAccept(continuityFileRecovered.capsule, continuityFileProposal);
    if (
      accepted.organism_id !== continuityFileMaterial.organism_id ||
      accepted.resource_root !== continuityFileMaterial.resource_root ||
      accepted.sequence !== "2"
    ) throw new Error("FILE_CONTINUITY_HANDOFF: accepted material mismatch");
    const [evidence] = productContinuity.evidence(accepted.capsule).slice(-1);
    const bytes = relayRecordBytes(evidence);
    const state = continuityParticipant.appendEvidence(evidence);
    if (
      !state.signing_authority || state.organism_id !== accepted.organism_id ||
      state.head_hash !== accepted.head_hash || state.sequence !== accepted.sequence
    ) throw new Error("FILE_CONTINUITY_HANDOFF: public evidence mismatch");
    if (fileCustody) {
      fileMode = "saved";
      savedFilePresent = true;
      armFileExpiry();
    }
    continuityFileAccepted = accepted;
    continuityFileProgress.handoff = true;
    continuityProgress.handoff = true;
    continuityProgress.stalled = false;
    renderContinuity(t("continuityHandoffAccepted"), "accept");
    continuityPublication.enqueue(bytes);
  } catch (error) {
    if (fileCustody) {
      fileReadOnly("continuityFileReadOnly");
      await checkSavedFile();
    } else renderContinuityFailure(error);
  } finally {
    continuityActionPending = false;
    renderContinuity();
  }
});

byId("continuity-remove-a").addEventListener("click", () => {
  if (byId("continuity-remove-a").disabled) return;
  continuityParticipant.removeAuthority();
  productContinuity.terminate();
  pilot?.retire(continuityFileObserved?.head_hash);
  p2pPlacement.destroy();
  continuityP2pReady = false;
  continuityTransport.close();
  continuityTransport = null;
  if (continuityPresenceTimer) clearInterval(continuityPresenceTimer);
  continuityPresenceTimer = null;
  continuityProgress.offline = true;
  renderContinuity(t("continuityOriginOffline"), "accept");
});

byId("continuity-continue").addEventListener("click", async () => {
  if (!canContinueFile()) return;
  continuityActionPending = true;
  renderContinuity();
  try {
    let recovered = continuityFileRecovered;
    if (fileMode !== "restored") {
      const corruptCopies = [...continuityFileAccepted.copies];
      const corrupt = decodeBase64Url(corruptCopies[0]);
      corrupt[Math.min(11, corrupt.byteLength - 1)] ^= 1;
      corruptCopies[0] = encodeBase64Url(corrupt);
      recovered = (fileCustody ?? productContinuity).recover(
        corruptCopies, continuityFileAccepted.head_hash, continuityFileAccepted.organism_id
      );
      if (recovered.valid_copies !== 2 || recovered.rejected_copies.length !== 1) {
        throw new Error("FILE_CONTINUITY_QUORUM: corrupt-copy falsification failed");
      }
    }
    if (recovered.resource_root !== continuityFileMaterial.resource_root ||
        recovered.head_hash !== continuityFileAccepted.head_hash) {
      throw new Error("FILE_CONTINUITY_QUORUM: recovery mismatch");
    }
    const continued = fileCustody
      ? await fileCustody.advance(continuityFileMaterial, recovered)
      : await productContinuity.continue(recovered.capsule, recovered.head_hash, recovered.resource);
    if (
      continued.sequence !== "3" ||
      continued.organism_id !== continuityFileMaterial.organism_id ||
      continued.resource_root !== continuityFileMaterial.resource_root
    ) throw new Error("FILE_CONTINUITY_CONTINUE: successor mismatch");
    const [evidence] = productContinuity.evidence(continued.capsule).slice(-1);
    const bytes = relayRecordBytes(evidence);
    const state = continuityParticipant.appendEvidence(evidence);
    if (
      !state.signing_authority || state.organism_id !== continued.organism_id ||
      state.head_hash !== continued.head_hash || state.sequence !== continued.sequence
    ) throw new Error("FILE_CONTINUITY_CONTINUE: public evidence mismatch");
    continuityFileContinued = continued;
    continuityFileRecovered = recovered;
    continuityFileProgress.recovered = true;
    continuityFileProgress.continued = true;
    continuityProgress.continue = true;
    continuityPublication.enqueue(bytes);
    showFileDownload(recovered);
    renderContinuity(t("continuityContinued"), "accept");
  } catch (error) {
    if (fileCustody) fileReadOnly("continuityFileReadOnly");
    else renderContinuityFailure(error);
  } finally {
    continuityActionPending = false;
    renderContinuity();
  }
});

byId("continuity-copy").addEventListener("click", async () => {
  if (!continuityJoinUrl) return;
  await navigator.clipboard.writeText(continuityJoinUrl);
  renderContinuity(t("continuityLinkCopied"), "accept");
});

renderContinuity(
  continuityJoinMode
    ? /^[A-Za-z0-9_-]{22}$/.test(continuityRoomId ?? "") ? t("continuityJoinReady") : t("continuityInvalidRoom")
    : t("continuityReady"),
  continuityJoinMode && !/^[A-Za-z0-9_-]{22}$/.test(continuityRoomId ?? "") ? "reject" : "neutral"
);

void checkSavedFile();

function loadTurnstile() {
  if (globalThis.turnstile?.render) return Promise.resolve(globalThis.turnstile);
  turnstileScriptPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.addEventListener("load", () => {
      if (globalThis.turnstile?.render) resolve(globalThis.turnstile);
      else reject(new Error("anti-abuse client did not initialize"));
    }, { once: true });
    script.addEventListener("error", () => reject(new Error("anti-abuse client unavailable")), { once: true });
    document.head.append(script);
  });
  return turnstileScriptPromise;
}

function invalidateTurnstileToken(message) {
  turnstileToken = null;
  byId("ask-gpt").disabled = true;
  byId("turnstile-status").textContent = message;
}

async function enableOptionalGpt() {
  const sitekey = document.querySelector('meta[name="mortalos-turnstile-site-key"]')?.content.trim();
  byId("turnstile-panel").hidden = false;
  if (!sitekey) {
    invalidateTurnstileToken(t("gptDisabled"));
    return;
  }
  const turnstile = await loadTurnstile();
  if (turnstileWidgetId !== null) turnstile.remove(turnstileWidgetId);
  turnstileWidgetId = turnstile.render(byId("turnstile-widget"), {
    action: TURNSTILE_ACTION,
    callback(token) {
      turnstileToken = token;
      byId("ask-gpt").hidden = false;
      byId("ask-gpt").disabled = false;
      byId("turnstile-status").textContent = t("antiAbuseComplete");
    },
    "error-callback"() {
      invalidateTurnstileToken(t("antiAbuseFailed"));
    },
    "expired-callback"() {
      invalidateTurnstileToken(t("antiAbuseExpired"));
    },
    sitekey,
    size: "flexible",
    theme: "dark"
  });
}

function deploymentManifest() {
  deploymentManifestPromise ??= fetch("/asset-manifest.json", { cache: "no-store" }).then(async (response) => {
    if (!response.ok) throw new Error(`release manifest HTTP ${response.status}`);
    const value = await response.json();
    if (
      value?.format !== "mortalos.lab-assets/1" ||
      !/^sha256:[A-Za-z0-9_-]{43}$/.test(value.asset_digest ?? "") ||
      !/^(?:local|[0-9a-f]{40})$/.test(value.source_commit ?? "")
    ) {
      throw new Error("release manifest schema mismatch");
    }
    return value;
  });
  return deploymentManifestPromise;
}

function renderCustodians(custodians) {
  const container = byId("custodian-cards");
  container.replaceChildren();
  custodians.forEach((custodian, index) => {
    const card = document.createElement("article");
    card.className = "custodian";
    card.dataset.keyId = custodian.key_id;
    const label = document.createElement("span");
    label.textContent = String.fromCharCode(65 + index);
    const key = document.createElement("p");
    key.textContent = shorten(custodian.key_id, 18, 9);
    key.title = custodian.key_id;
    const security = document.createElement("small");
    security.textContent = custodian.private_extractable === false && custodian.private_export_rejected
      ? "private export blocked"
      : "security self-test failed";
    card.append(label, key, security);
    container.append(card);
  });
}

function renderLiveState() {
  const state = incubator.publicState;
  byId("live-identity").textContent = shorten(state.organism_id, 20, 10);
  byId("live-identity").title = state.organism_id ?? "";
  byId("live-sequence").textContent = state.sequence === null ? "—" : `sequence ${state.sequence}`;
  if (state.custodians.length) renderCustodians(state.custodians);
  const logicalState = state.state;
  byId("state-pulse-count").textContent = t("pulseCount", { count: logicalState?.pulse_count ?? 0 });
  if (logicalState?.avatar_seed) {
    const seed = decodeBase64Url(logicalState.avatar_seed);
    const hue = seed ? ((seed[0] * 256 + seed[1]) % 360) : 165;
    byId("state-avatar").style.setProperty("--avatar-color", `hsl(${hue} 82% 68%)`);
    byId("state-avatar").style.setProperty("--avatar-glow", `${0.7 + Math.min(logicalState.pulse_count, 20) * 0.04}rem`);
  }
}

function handleError(error, scope = "Lab") {
  const message = error instanceof Error ? error.message : String(error);
  setStatus(liveStatus, `${scope} failed`, "reject");
  log(`${scope} failed closed: ${message}`);
}

function renderDurableState(message = null, stateKind = "neutral") {
  const state = durableParticipant.publicState;
  byId("durable-details").hidden = !state.configured;
  byId("durable-identity").textContent = state.organism_id ?? "—";
  byId("durable-sequence").textContent = state.sequence ?? "—";
  byId("durable-state").textContent = state.pulse_count === null ? "—" : t("pulseCount", { count: state.pulse_count });
  byId("durable-storage").textContent = state.storage.join(" · ") || "—";
  byId("nurture-durable").disabled = !state.signing_authority;
  byId("remove-durable-authority").disabled = !state.signing_authority;
  byId("enable-durable").disabled = state.configured || !byId("durable-consent").checked;
  if (message) setStatus(byId("durable-status"), message, stateKind);
}

byId("durable-consent").addEventListener("change", () => renderDurableState());
byId("enable-durable").addEventListener("click", async () => {
  const button = byId("enable-durable");
  buttonBusy(button, true, t("durableCreating"));
  try {
    if (!byId("durable-consent").checked) throw new Error("explicit persistence consent is required");
    await durableParticipant.create(Number(byId("durable-expiry").value));
    renderDurableState(t("durableCreated"), "accept");
    log(t("durableCreated"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    renderDurableState(t("durableFailed", { message }), "reject");
  } finally {
    buttonBusy(button, false);
    renderDurableState();
  }
});
byId("nurture-durable").addEventListener("click", async () => {
  const button = byId("nurture-durable");
  buttonBusy(button, true, t("nurturing"));
  try {
    const state = await durableParticipant.nurture();
    renderDurableState(t("durableNurtured", { count: state.pulse_count, sequence: state.sequence }), "accept");
    log(t("durableNurtured", { count: state.pulse_count, sequence: state.sequence }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    renderDurableState(t("durableFailed", { message }), "reject");
  } finally {
    buttonBusy(button, false);
    renderDurableState();
  }
});
byId("remove-durable-authority").addEventListener("click", async () => {
  try {
    await durableParticipant.removeAuthority();
    renderDurableState(t("durableRemoved"), "reject");
    log(t("durableRemoved"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    renderDurableState(t("durableFailed", { message }), "reject");
  }
});

if (DurableParticipant.supported()) {
  durableStoreExists().then(async (exists) => {
    if (!exists) return;
    const restored = await durableParticipant.restore();
    if (restored) renderDurableState(
      restored.signing_authority ? t("durableRestored") : t("durableRestoredReadOnly"),
      restored.signing_authority ? "accept" : "reject"
    );
  }).catch((error) => {
    renderDurableState(t("durableFailed", { message: error instanceof Error ? error.message : String(error) }), "reject");
  });
}

createButton.addEventListener("click", async () => {
  buttonBusy(createButton, true, "Creating…");
  setStatus(liveStatus, "Generating three keys", "busy");
  try {
    const { result } = await incubator.birth();
    renderLiveState();
    setStatus(liveStatus, "Genesis accepted", "accept");
    log(`Live Genesis ${result.status}; identity ${result.organism_id}`);
    createButton.disabled = true;
    oneButton.disabled = false;
    nurtureButton.disabled = false;
    exportButton.disabled = false;
  } catch (error) {
    handleError(error, "Live birth");
    createButton.disabled = false;
  } finally {
    buttonBusy(createButton, false);
  }
});

oneButton.addEventListener("click", async () => {
  buttonBusy(oneButton, true, `Asking custodian ${String.fromCharCode(65 + Number(firstSigner.value))}…`);
  try {
    if (firstSigner.value === secondSigner.value) throw new Error("choose two different custodians");
    const result = await incubator.tryOneSigner(Number(firstSigner.value));
    byId("one-key-verdict").textContent = verdict(result);
    log(`One-signature candidate: ${verdict(result)}`);
    oneButton.disabled = true;
    nurtureButton.disabled = true;
    completeButton.disabled = false;
    firstSigner.disabled = true;
    secondSigner.disabled = true;
  } catch (error) {
    handleError(error, "One-signature check");
    oneButton.disabled = false;
  } finally {
    buttonBusy(oneButton, false);
  }
});

completeButton.addEventListener("click", async () => {
  buttonBusy(completeButton, true, `Asking custodian ${String.fromCharCode(65 + Number(secondSigner.value))}…`);
  try {
    const result = await incubator.completeHeartbeat(Number(secondSigner.value));
    byId("two-key-verdict").textContent = verdict(result);
    renderLiveState();
    setStatus(liveStatus, "Heartbeat accepted", "accept");
    log(`Same heartbeat body with a second signature: ${verdict(result)} at sequence ${result.sequence}`);
    completeButton.disabled = true;
    replayButton.disabled = false;
    retireButton.disabled = false;
    nurtureButton.disabled = false;
  } catch (error) {
    handleError(error, "Quorum completion");
    completeButton.disabled = false;
  } finally {
    buttonBusy(completeButton, false);
  }
});

replayButton.addEventListener("click", () => {
  try {
    const result = incubator.replayLast();
    byId("replay-verdict").textContent = verdict(result);
    log(`Exact accepted Pulse replay: ${verdict(result)}`);
    replayButton.disabled = true;
  } catch (error) {
    handleError(error, "Replay check");
  }
});

nurtureButton.addEventListener("click", async () => {
  buttonBusy(nurtureButton, true, t("nurturing"));
  try {
    if (firstSigner.value === secondSigner.value) throw new Error("choose two different custodians");
    const { result, state } = await incubator.nurture([
      Number(firstSigner.value),
      Number(secondSigner.value)
    ]);
    renderLiveState();
    replayButton.disabled = false;
    retireButton.disabled = false;
    log(t("nurtured", { count: state.state.pulse_count, sequence: result.sequence }));
  } catch (error) {
    handleError(error, "State transition");
  } finally {
    buttonBusy(nurtureButton, false);
    nurtureButton.disabled = incubator.publicState.retired;
  }
});

retireButton.addEventListener("click", async () => {
  buttonBusy(retireButton, true, "Terminating…");
  try {
    const result = await incubator.retire();
    const summary = `${result.mortality.status}; unsigned continuation ${verdict(result.continuation)}`;
    byId("retirement-result").textContent = `${summary}. No irreversible-loss claim was supplied, so death is not proven.`;
    setStatus(liveStatus, "Local authority unavailable", "reject");
    log(`Local Workers terminated: ${summary}`);
    retireButton.disabled = true;
    replayButton.disabled = true;
    nurtureButton.disabled = true;
  } catch (error) {
    handleError(error, "Custodian termination");
    retireButton.disabled = false;
  } finally {
    buttonBusy(retireButton, false);
  }
});

exportButton.addEventListener("click", () => {
  try {
    lastBundle = createEvidenceBundle(incubator.publicState.records);
    const bytes = canonicalBytes(lastBundle);
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "mortalos-lab-evidence.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    byId("export-digest").textContent = lastBundle.digest;
    log(`Experimental public evidence exported: ${lastBundle.digest}`);
  } catch (error) {
    handleError(error, "Evidence export");
  }
});

function renderImportedProof(proof) {
  byId("import-identity").textContent = proof.organism_id;
  byId("import-head").textContent = proof.head_hash;
  byId("import-sequence").textContent = proof.sequence;
  byId("import-objects").textContent = String(proof.accepted_objects);
  byId("imported-life-card").hidden = false;
  setStatus(byId("import-status"), t("importVerified"), "accept");
}

async function importEvidenceFile(file) {
  importedProof = null;
  byId("imported-life-card").hidden = true;
  setStatus(byId("import-status"), t("importVerifying"), "busy");
  try {
    if (!(file instanceof File)) throw new TypeError("choose one evidence file");
    if (file.size > LAB_EVIDENCE_MAX_BYTES) throw new TypeError("evidence import exceeds the 2 MiB limit");
    if (file.type && file.type !== "application/json" && !file.name.toLowerCase().endsWith(".json")) {
      throw new TypeError("evidence import must be a JSON file");
    }
    const { replay } = importEvidenceBundleBytes(await file.arrayBuffer());
    importedProof = {
      ...replay,
      mode: "verified_read_only",
      signing_authority: false
    };
    renderImportedProof(importedProof);
    log(`Imported public evidence verified locally: ${replay.digest}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(byId("import-status"), t("importRejected", { message }), "reject");
    log(`Evidence import failed closed: ${message}`);
  }
}

const importFile = byId("import-file");
const importDrop = byId("import-drop");
importDrop.addEventListener("click", () => importFile.click());
importDrop.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    importFile.click();
  }
});
for (const type of ["dragenter", "dragover"]) {
  importDrop.addEventListener(type, (event) => {
    event.preventDefault();
    importDrop.classList.add("dragover");
  });
}
for (const type of ["dragleave", "drop"]) {
  importDrop.addEventListener(type, (event) => {
    event.preventDefault();
    importDrop.classList.remove("dragover");
  });
}
importDrop.addEventListener("drop", (event) => importEvidenceFile(event.dataTransfer?.files?.[0]));
importFile.addEventListener("change", async () => {
  await importEvidenceFile(importFile.files?.[0]);
  importFile.value = "";
});

function resultRow(label, value, testId) {
  const row = document.createElement("div");
  row.className = "result-row";
  if (testId) row.dataset.testid = testId;
  const name = document.createElement("span");
  name.textContent = label;
  const result = document.createElement("strong");
  result.textContent = String(value);
  row.append(name, result);
  return row;
}

byId("guided-start").addEventListener("click", () => {
  const button = byId("guided-start");
  buttonBusy(button, true, t("baselineRunning"));
  setStatus(byId("guided-status"), t("baselineRunning"), "busy");
  try {
    referenceProof = runReferenceProof({ lifecycle, fork });
    const accepted = referenceProof.steps.filter((step) => step.status === "accept").length;
    byId("guided-baseline").textContent = `${accepted}/${referenceProof.steps.length} lifecycle steps accepted · replay ${referenceProof.replay.code} · fork ${referenceProof.fork.sibling}`;
    setStatus(byId("guided-status"), t("baselineProven"), "accept");
    byId("run-local-attack").disabled = false;
    byId("enable-gpt").disabled = false;
    button.disabled = true;
    log("90-second proof baseline established from committed public evidence");
  } catch (error) {
    byId("guided-baseline").textContent = "Failed closed";
    setStatus(byId("guided-status"), t("baselineFailed"), "reject");
    button.disabled = false;
    log(`Guided baseline failed closed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    buttonBusy(button, false);
  }
});

async function runGuidedProposal(proposal, source) {
  if (!referenceProof) throw new Error("run the deterministic baseline first");
  const scenarioKind = byId("scenario-kind").value;
  const compiled = await compileScenario(proposal, scenarioKind);
  const kernel = await runCompiledScenario(compiled);
  const modelPrediction = `${proposal.prediction.status} / ${proposal.prediction.code ?? "no code"}`;
    const kernelActual = `${kernel.actual.status} / ${kernel.actual.code ?? "no code"}`;
    byId("gpt-proposal").textContent = `${source} chose ${compiled.scenario.mutation}`;
    byId("model-prediction").textContent = modelPrediction;
    byId("kernel-actual").textContent = kernelActual;
    byId("compiled-digest").textContent = compiled.digest;
    byId("scenario-rationale").textContent = `Untrusted proposal note: ${proposal.rationale}`;
    guidedScenario = { compiled, kernel, model: source, proposal, replay: null };
    byId("replay-without-gpt").disabled = false;
    byId("run-local-attack").disabled = true;
    byId("ask-gpt").disabled = true;
    byId("enable-gpt").disabled = true;
    byId("scenario-kind").disabled = true;
    byId("scenario-hypothesis").disabled = true;
    setStatus(
      byId("guided-status"),
      kernel.matches_trusted_expectation ? t("kernelDecided") : t("kernelMismatch"),
      kernel.matches_trusted_expectation ? "accept" : "reject"
    );
    log(`${source} proposal ${compiled.scenario.mutation}; authoritative kernel result ${kernelActual}`);
}

byId("run-local-attack").addEventListener("click", async () => {
  const button = byId("run-local-attack");
  buttonBusy(button, true, t("compilingOffline"));
  setStatus(byId("guided-status"), t("runningOffline"), "busy");
  try {
    await runGuidedProposal(
      createCuratedScenarioProposal(byId("scenario-kind").value),
      "curated-offline/1"
    );
  } catch (error) {
    byId("gpt-proposal").textContent = t("proposalFailed");
    setStatus(byId("guided-status"), t("scenarioFailed"), "reject");
    button.disabled = false;
    log(`Guided scenario failed closed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    buttonBusy(button, false);
  }
});

byId("enable-gpt").addEventListener("click", async () => {
  const button = byId("enable-gpt");
  buttonBusy(button, true, t("gptLoading"));
  try {
    await enableOptionalGpt();
    button.disabled = true;
  } catch (error) {
    invalidateTurnstileToken(t("gptEnableFailed"));
    button.disabled = false;
    log(`Optional GPT unavailable: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    buttonBusy(button, false);
  }
});

byId("ask-gpt").addEventListener("click", async () => {
  const button = byId("ask-gpt");
  buttonBusy(button, true, t("gptRunning"));
  setStatus(byId("guided-status"), t("generatingScenario"), "busy");
  try {
    if (!referenceProof) throw new Error("run the deterministic baseline first");
    if (!turnstileToken) throw new Error("complete the anti-abuse check first");
    const scenarioKind = byId("scenario-kind").value;
    const hypothesis = byId("scenario-hypothesis").value.trim();
    if (!hypothesis) throw new Error("enter a hypothesis");
    const token = turnstileToken;
    invalidateTurnstileToken(t("tokenSubmitted"));
    const response = await fetch(scenarioApiUrl(globalThis.location.href), {
      method: "POST",
      headers: { "content-type": "application/json", [TURNSTILE_HEADER]: token },
      body: JSON.stringify({
        client_id: scenarioClientId,
        format: SCENARIO_REQUEST_FORMAT,
        hypothesis,
        scenario_kind: scenarioKind
      })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(`scenario API ${payload?.error ?? response.status}`);
    if (!/^gpt-5\.6(?:-|$)/.test(payload?.model ?? "")) throw new Error("unexpected scenario model");
    await runGuidedProposal(payload.proposal, payload.model);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Optional GPT failed closed: ${message}; switching to curated offline attack`);
    try {
      await runGuidedProposal(
        createCuratedScenarioProposal(byId("scenario-kind").value),
        "curated-offline/1 (GPT fallback)"
      );
      byId("turnstile-status").textContent = t("gptFallback", { message });
    } catch (fallbackError) {
      byId("gpt-proposal").textContent = t("proposalFailed");
      setStatus(byId("guided-status"), t("scenarioFailed"), "reject");
      button.disabled = false;
      log(`Offline fallback failed closed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
    }
  } finally {
    buttonBusy(button, false);
  }
});

byId("replay-without-gpt").addEventListener("click", async () => {
  const button = byId("replay-without-gpt");
  buttonBusy(button, true, t("replayRunning"));
  try {
    if (!guidedScenario) throw new Error("no compiled scenario exists");
    const replay = await runCompiledScenario(guidedScenario.compiled);
    const identical = JSON.stringify(replay.actual) === JSON.stringify(guidedScenario.kernel.actual);
    if (!identical) throw new Error("offline replay changed the kernel result");
    guidedScenario.replay = replay;
    const manifest = await deploymentManifest();
    byId("offline-replay").textContent = `PASS · ${guidedScenario.compiled.digest} · ${replay.actual.status} / ${replay.actual.code ?? "no code"}`;
    byId("release-asset-digest").textContent = manifest.asset_digest;
    byId("release-source-commit").textContent = manifest.source_commit;
    byId("guided-complete").hidden = false;
    setStatus(byId("guided-status"), t("offlineReplayExact"), "accept");
    button.disabled = true;
    log(`Offline replay byte/result identity: ${guidedScenario.compiled.digest}`);
  } catch (error) {
    byId("offline-replay").textContent = "Failed closed";
    setStatus(byId("guided-status"), t("replayFailed"), "reject");
    button.disabled = false;
    log(`Offline replay failed closed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    buttonBusy(button, false);
  }
});

byId("run-another-attack").addEventListener("click", () => {
  guidedScenario = null;
  byId("scenario-kind").disabled = false;
  byId("scenario-hypothesis").disabled = false;
  byId("run-local-attack").disabled = false;
  byId("enable-gpt").disabled = false;
  byId("ask-gpt").disabled = true;
  byId("ask-gpt").hidden = true;
  byId("turnstile-panel").hidden = true;
  invalidateTurnstileToken(t("turnstileNotEnabled"));
  if (turnstileWidgetId !== null && globalThis.turnstile?.remove) {
    globalThis.turnstile.remove(turnstileWidgetId);
    turnstileWidgetId = null;
  }
  byId("replay-without-gpt").disabled = true;
  byId("gpt-proposal").textContent = "Waiting for a new bounded proposal";
  byId("model-prediction").textContent = "—";
  byId("kernel-actual").textContent = "—";
  byId("compiled-digest").textContent = "—";
  byId("scenario-rationale").textContent = t("noProposal");
  byId("offline-replay").textContent = "Not run";
  byId("guided-complete").hidden = true;
  setStatus(byId("guided-status"), t("readyAnother"), "neutral");
  byId("scenario-kind").focus();
  log("Guided attack reset; deterministic baseline retained");
});

byId("run-reference").addEventListener("click", () => {
  const button = byId("run-reference");
  buttonBusy(button, true, "Validating evidence…");
  setStatus(byId("reference-status"), "Running", "busy");
  try {
    referenceProof = runReferenceProof({ lifecycle, fork });
    const results = byId("reference-results");
    results.replaceChildren(
      resultRow("Accepted lifecycle", `${referenceProof.steps.filter((step) => step.status === "accept").length}/${referenceProof.steps.length}`, "reference-lifecycle"),
      resultRow("Complete A/B/C turnover", referenceProof.complete_initial_turnover, "reference-turnover"),
      resultRow("Replay", referenceProof.replay.code, "reference-replay"),
      resultRow("Identity mutation", verdict(referenceProof.mutations.identity), "mutation-identity"),
      resultRow("Payload mutation", verdict(referenceProof.mutations.payload), "mutation-payload"),
      resultRow("Signature mutation", verdict(referenceProof.mutations.signature), "mutation-signature"),
      resultRow("One-approval mutation", verdict(referenceProof.mutations.one_approval), "mutation-quorum"),
      resultRow("Signed sibling", referenceProof.fork.sibling, "reference-fork"),
      resultRow("Post-fork candidate", referenceProof.fork.post_fork, "reference-post-fork"),
      resultRow("Resurrection attempt", referenceProof.resurrection.code, "reference-resurrection"),
      resultRow("Conditional mortality", referenceProof.mortality.status, "reference-mortality"),
      resultRow("Clone identity separate", referenceProof.clone.identity_separate, "reference-clone")
    );
    setStatus(byId("reference-status"), "Kernel proof complete", "accept");
    log(`Reference proof complete; identity ${referenceProof.organism_id}; head ${referenceProof.head_hash}`);
    button.disabled = true;
  } catch (error) {
    setStatus(byId("reference-status"), "Failed closed", "reject");
    log(`Reference proof failed closed: ${error instanceof Error ? error.message : String(error)}`);
    button.disabled = false;
  } finally {
    buttonBusy(button, false);
  }
});

function runCorpus() {
  return new Promise((resolve, reject) => {
    const worker = new Worker("./corpus-worker.js", { type: "module", name: "mortalos-corpus" });
    const id = "complete-portable-corpus";
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error("corpus Worker timed out"));
    }, 120_000);
    worker.addEventListener("message", ({ data }) => {
      const allowed = [
        "adversarial_cases", "adversarial_rejected", "exact", "fork", "format", "id",
        "boundary_passed", "boundary_total", "named_passed", "named_total",
        "post_fork", "replay", "shared_memory_available", "type"
      ];
      if (data?.id !== id) return;
      clearTimeout(timer);
      worker.terminate();
      if (data.type === "error") {
        reject(new Error(data.message || "corpus Worker failed"));
      } else if (data.type !== "result" || Object.keys(data).some((key) => !allowed.includes(key))) {
        reject(new Error("corpus Worker response was not allowlisted"));
      } else {
        resolve(data);
      }
    });
    worker.addEventListener("error", (event) => {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(event.message || "corpus Worker failed"));
    });
    worker.postMessage({ id, type: "run" });
  });
}

byId("run-corpus").addEventListener("click", async () => {
  const button = byId("run-corpus");
  buttonBusy(button, true, "Running 10,000 cases…");
  try {
    corpusProof = await runCorpus();
    if (!corpusProof.exact) throw new Error("browser corpus differs from committed expected result");
    if (!corpusProof.shared_memory_available) {
      throw new Error("cross-origin isolation did not expose SharedArrayBuffer to the corpus Worker");
    }
    byId("corpus-result").textContent = `${corpusProof.named_passed}/${corpusProof.named_total} named · ${corpusProof.boundary_passed}/${corpusProof.boundary_total} boundary · ${corpusProof.adversarial_rejected}/${corpusProof.adversarial_cases} adversarial · SAB rejected · exact`;
    log(`Portable corpus byte-equivalent: ${corpusProof.exact}`);
    button.disabled = true;
  } catch (error) {
    byId("corpus-result").textContent = "Failed closed";
    log(`Portable corpus failed closed: ${error instanceof Error ? error.message : String(error)}`);
    button.disabled = false;
  } finally {
    buttonBusy(button, false);
  }
});

globalThis.addEventListener("pagehide", () => {
  incubator.shutdown();
  durableParticipant.close();
  continuityUnsubscribe?.();
  continuityPublication?.close();
  fileCustody?.close();
  continuityTransport?.close();
  p2pPlacement.destroy();
  productContinuity.terminate();
  if (continuityFileDownloadUrl) URL.revokeObjectURL(continuityFileDownloadUrl);
  if (continuityPresenceTimer) clearInterval(continuityPresenceTimer);
});
globalThis.addEventListener("pageshow", (event) => {
  if (event.persisted) globalThis.location.reload();
});

globalThis.__MORTALOS_LAB__ = Object.freeze({
  publicSnapshot() {
    return structuredClone({
      secure_context: globalThis.isSecureContext,
      live: incubator.publicState,
      reference: referenceProof,
      corpus: corpusProof,
      export_bundle: lastBundle,
      imported_proof: importedProof,
      continuity: {
        file: {
          file_name: continuityFileMaterial?.file_name ?? continuityFile?.name ?? null,
          lineage: activeContinuityFileLineage(),
          private_material_exposed: false,
          valid_copies: continuityFileRecovered?.valid_copies ?? null,
          progress: { ...continuityFileProgress },
          routes: pilot?.routes ?? [],
          resource_root: continuityFileMaterial?.resource_root ?? null,
          resource_size: continuityFileMaterial?.resource_size ?? continuityFile?.size ?? 0,
          transport: p2pPlacement.snapshot()
        },
        participant: continuityParticipant?.publicState ?? null,
        presence: [...continuityPresence],
        publication: continuityPublication?.snapshot ?? null,
        progress: { ...continuityProgress },
        retention: fileMode,
        role: continuityRole
      },
      durable: durableParticipant.publicState,
      scenario: guidedScenario ? {
        compiled_digest: guidedScenario.compiled.digest,
        kernel: guidedScenario.kernel,
        model: guidedScenario.model,
        proposal: guidedScenario.proposal,
        replay: guidedScenario.replay
      } : null
    });
  }
});
