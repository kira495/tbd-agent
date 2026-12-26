import { createHash, randomUUID } from "node:crypto";
import express from "express";
import { Firestore, Timestamp } from "@google-cloud/firestore";

import {
  TERMINAL_STATES,
  clean,
  encryptJson,
  event,
  exactBearer,
  initialRun,
  publicRunDocument,
  safeError,
  sha256,
  validateChallenge,
  validateContract,
  validateProfile,
} from "./lib.mjs";
import { interpretIntent } from "./intent-compiler.mjs";
import { createExtractionClient } from "../../services/extraction-broker/extractor.mjs";
import { bookingContractPolicy, bookingExecutionPolicy } from "./capability-policy.mjs";
import { consumeHostedProfileRelease } from "./hosted-profile-release.mjs";
import { replayPromotionInternals, validateHostedReplayPromotion } from "./replay-promotion.mjs";

const config = Object.freeze({
  projectId: clean(process.env.GOOGLE_CLOUD_PROJECT, 100),
  databaseId: clean(process.env.WINDOW_FIRESTORE_DATABASE || "window-booking", 100),
  region: clean(process.env.GOOGLE_CLOUD_REGION || "us-central1", 100),
  jobName: clean(process.env.WINDOW_BOOKING_JOB || "window-booking-session", 100),
  apiToken: clean(process.env.WINDOW_BOOKING_API_TOKEN, 2048),
  dataEncryptionKey: clean(process.env.WINDOW_DATA_ENCRYPTION_KEY, 1000),
  agentMailbox: clean(process.env.WINDOW_AGENT_MAILBOX, 320).toLowerCase(),
  tasksInline: process.env.WINDOW_TASKS_INLINE === "1",
  jobWorker: process.env.WINDOW_JOB_WORKER === "1",
  runId: clean(process.env.WINDOW_RUN_ID, 100),
});

for (const [key, value] of Object.entries(config)) {
  if (["tasksInline", "jobWorker", "runId"].includes(key)) continue;
  if (!value) throw new Error(`Missing required runtime configuration: ${key}`);
}

const db = new Firestore({ projectId: config.projectId, databaseId: config.databaseId, ignoreUndefinedProperties: false });
const runs = db.collection("bookingRuns");
const locks = db.collection("bookingLocks");
const aliases = db.collection("emailAliasBindings");
const capabilityPauses = db.collection("capabilityPauses");
const extractionClient = createExtractionClient({
  project: config.projectId,
  tokenProvider: async () => {
    const response = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", { headers: { "metadata-flavor": "Google" } });
    if (!response.ok) throw new Error("The extraction identity is unavailable.");
    const accessToken = clean((await response.json()).access_token, 4096);
    if (!accessToken) throw new Error("The extraction identity is empty.");
    return accessToken;
  },
});

function now() {
  return Timestamp.now();
}

function runRef(runId) {
  return runs.doc(clean(runId, 100));
}

function ownerHash(value) {
  return sha256(clean(value, 500)).slice("sha256:".length);
}

function ownerFromRequest(request) {
  const value = clean(request.get("x-window-user-id"), 500);
  if (!value) {
    const error = new Error("An authenticated site user is required.");
    error.status = 401;
    throw error;
  }
  return ownerHash(value);
}

async function ownedDocument(runId, owner) {
  const snapshot = await runRef(runId).get();
  if (!snapshot.exists || snapshot.data()?.ownerHash !== owner) return null;
  return { id: snapshot.id, ...snapshot.data() };
}

function apiAuthentication(request, response, next) {
  if (!exactBearer(request.get("x-window-api-token"), config.apiToken)) {
    response.status(401).json({ error: "Unauthorized." });
    return;
  }
  next();
}

async function createRun(owner, contract, profile) {
  const capabilityKey = `${contract.provider}/${contract.capability}`;
  const pause = await capabilityPauses.doc(ownerHash(capabilityKey)).get();
  if (pause.exists && pause.data()?.status === "paused") {
    const error = new Error(`Capability is paused pending replay and re-promotion: ${capabilityKey}.`);
    error.status = 409;
    throw error;
  }
  const runId = `live_${randomUUID()}`;
  const expiresAt = Timestamp.fromMillis(Date.now() + 30 * 60 * 1000);
  const profileHandle = `profile_${randomUUID().replaceAll("-", "")}`;
  const lockId = ownerHash(`${owner}:${contract.digest}`);
  const document = {
    id: runId,
    ownerHash: owner,
    state: "queued",
    providerMode: "hosted_browser_beta",
    profileHandle,
    profileCipher: encryptJson(profile, config.dataEncryptionKey),
    profileUsesRemaining: 1,
    run: initialRun(runId, contract),
    checkoutChallenge: null,
    disclosureChallenge: null,
    reservationChallenge: null,
    cancellationPolicy: "",
    createdAt: now(),
    updatedAt: now(),
    expiresAt,
    lockId,
  };
  const reference = runRef(runId);
  const lockReference = locks.doc(lockId);
  await db.runTransaction(async (transaction) => {
    const lock = await transaction.get(lockReference);
    if (lock.exists && Number(lock.data()?.expiresAt?.toMillis?.() ?? 0) > Date.now()) {
      const error = new Error("This exact intent already has an active hosted booking session.");
      error.status = 409;
      throw error;
    }
    transaction.create(reference, document);
    transaction.set(lockReference, { runId, ownerHash: owner, expiresAt, updatedAt: now() });
  });
  return document;
}

async function enqueueSession(runId) {
  if (config.tasksInline) {
    const { runHostedSession } = await import("./browser-session.mjs");
    setTimeout(() => runHostedSession({ runId, store, dataEncryptionKey: config.dataEncryptionKey }).catch(() => {}), 0);
    return;
  }
  const metadataResponse = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
    headers: { "metadata-flavor": "Google" },
  });
  if (!metadataResponse.ok) throw new Error("The hosted worker identity token was unavailable.");
  const accessToken = clean((await metadataResponse.json()).access_token, 4096);
  if (!accessToken) throw new Error("The hosted worker identity token was empty.");
  const jobResponse = await fetch(
    `https://run.googleapis.com/v2/projects/${encodeURIComponent(config.projectId)}/locations/${encodeURIComponent(config.region)}/jobs/${encodeURIComponent(config.jobName)}:run`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        overrides: {
          containerOverrides: [{ env: [{ name: "WINDOW_RUN_ID", value: runId }] }],
          taskCount: 1,
          timeout: "1800s",
        },
      }),
    },
  );
  if (!jobResponse.ok) {
    const detail = clean(await jobResponse.text(), 500);
    throw new Error(`The hosted booking job could not start (${jobResponse.status}). ${detail}`);
  }
}

async function transition(runId, expectedStates, nextState, updater) {
  return db.runTransaction(async (transaction) => {
    const reference = runRef(runId);
    const snapshot = await transaction.get(reference);
    if (!snapshot.exists) return null;
    const current = { id: snapshot.id, ...snapshot.data() };
    if (!expectedStates.includes(current.state)) return null;
    const updated = updater(current) ?? current;
    updated.state = nextState;
    updated.updatedAt = now();
    transaction.set(reference, updated);
    return updated;
  });
}

async function block(runId, detail) {
  return db.runTransaction(async (transaction) => {
    const reference = runRef(runId);
    const snapshot = await transaction.get(reference);
    if (!snapshot.exists) return null;
    const current = { id: snapshot.id, ...snapshot.data() };
    if (TERMINAL_STATES.has(current.state)) return current;
    current.state = "blocked";
    current.updatedAt = now();
    current.run.receipt = {
      ...current.run.receipt,
      status: "blocked",
      finalSubmissionAllowed: false,
      effectStatus: current.run.receipt.effectStatus === "dispatching" ? "unknown" : current.run.receipt.effectStatus,
      proof: [...current.run.receipt.proof, "Hosted operator stopped without a verified new reservation"],
      explanation: clean(detail, 600),
    };
    current.run.events.push(event("stop", "Hosted session stopped safely", clean(detail, 600), "blocked"));
    transaction.set(reference, current);
    return current;
  });
}

async function unknown(runId, detail, outcomeEvidence) {
  return db.runTransaction(async (transaction) => {
    const reference = runRef(runId);
    const snapshot = await transaction.get(reference);
    if (!snapshot.exists) return null;
    const current = { id: snapshot.id, ...snapshot.data() };
    if (current.state === "succeeded") return current;
    current.state = "unknown";
    current.updatedAt = now();
    current.run.receipt = {
      ...current.run.receipt,
      status: "unknown_live",
      finalSubmissionAllowed: false,
      effectStatus: "unknown",
      outcomeEvidence: outcomeEvidence ? (() => {
        const { providerPath = null, state = null, reasons = [], facts = null, ...rest } = outcomeEvidence;
        return { providerPath, state, reasons: Array.from(reasons || []), facts: facts || { ...rest, observedAt: new Date().toISOString() } };
      })() : current.run.receipt.outcomeEvidence,
      proof: [...current.run.receipt.proof, "Final dispatch was checkpointed exactly once", "Blind retry is forbidden; reconcile by browser confirmation or run-bound email"],
      explanation: `The final reservation may have committed, but exact provider proof was not recognized. ${clean(detail, 500)}`,
    };
    current.run.events.push(event("reconcile", "Final outcome is unknown", "The final control will not be pressed again. Check the run-bound confirmation email or provider receipt.", "unknown"));
    transaction.set(reference, current);
    return current;
  });
}

function aliasFor(mailbox, runId) {
  const [local, domain] = mailbox.split("@");
  if (!local || !domain) throw new Error("WINDOW_AGENT_MAILBOX is invalid.");
  const tag = runId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-32);
  return `${local.split("+")[0]}+${tag}@${domain}`;
}

async function mintAlias(document) {
  const scope = JSON.stringify([document.id, document.run.contract.id, bookingExecutionPolicy.provider, bookingExecutionPolicy.origin, bookingExecutionPolicy.purpose]);
  const bindingId = `mailbnd_${createHash("sha256").update(scope).digest("hex").slice(0, 40)}`;
  const reference = aliases.doc(bindingId);
  return db.runTransaction(async (transaction) => {
    const existing = await transaction.get(reference);
    if (existing.exists) return { bindingId, alias: existing.data().alias };
    const createdAt = new Date().toISOString();
    const alias = aliasFor(config.agentMailbox, document.id);
    transaction.create(reference, {
      binding_id: bindingId,
      alias,
      mailbox: config.agentMailbox,
      scheme: "plus",
      run_id: document.id,
      intent_id: document.run.contract.id,
      provider: bookingExecutionPolicy.provider,
      origin: bookingExecutionPolicy.origin,
      purpose: bookingExecutionPolicy.purpose,
      status: "active",
      placeholder: false,
      created_at: createdAt,
      revoked_at: null,
    });
    return { bindingId, alias };
  });
}

async function releaseLock(runId) {
  const snapshot = await runRef(runId).get();
  if (!snapshot.exists) return;
  const lockId = snapshot.data().lockId ?? snapshot.data().ownerHash;
  const reference = locks.doc(lockId);
  await db.runTransaction(async (transaction) => {
    const lock = await transaction.get(reference);
    if (lock.exists && lock.data().runId === runId) transaction.delete(reference);
  });
}

const store = Object.freeze({
  async get(runId) {
    const snapshot = await runRef(runId).get();
    return snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
  },
  transition,
  block,
  unknown,
  mintAlias,
  async releaseProfile(runId, request) {
    return db.runTransaction(async (transaction) => {
      const reference = runRef(runId);
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists) throw new Error("The hosted profile run no longer exists.");
      const current = { id: snapshot.id, ...snapshot.data() };
      const release = consumeHostedProfileRelease(current, request);
      current.updatedAt = now();
      transaction.set(reference, current);
      return release;
    });
  },
  releaseLock,
  async pauseCapability(key, bundle) {
    const failingSnapshotDigest = bundle?.failingSnapshot ? replayPromotionInternals.digest(bundle.failingSnapshot) : null;
    await capabilityPauses.doc(ownerHash(key)).set({
      ...bundle,
      key,
      status: "paused",
      adapterVersion: bookingExecutionPolicy.adapterVersion,
      promotionLevel: bookingExecutionPolicy.promotionLevel,
      failingSnapshotDigest,
      updatedAt: now(),
    });
  },
});

const confirmations = Object.freeze({
  checkout: {
    state: "prepared",
    nextState: "checkout_authorized",
    field: "checkoutChallenge",
    action: bookingExecutionPolicy.checkoutAction.id,
    boundary: bookingExecutionPolicy.checkoutAction.boundary,
  },
  disclosure: {
    state: "checkout_ready",
    nextState: "disclosure_authorized",
    field: "disclosureChallenge",
    action: bookingExecutionPolicy.disclosureAction.id,
    boundary: bookingExecutionPolicy.disclosureAction.boundary,
  },
  reservation: {
    state: "armed",
    nextState: "reservation_authorized",
    field: "reservationChallenge",
    action: bookingExecutionPolicy.reservationAction.id,
    boundary: bookingExecutionPolicy.reservationAction.boundary,
  },
});

async function confirmRun(runId, owner, kind, response) {
  const definition = confirmations[kind];
  if (!definition) {
    const error = new Error("Unknown confirmation boundary.");
    error.status = 404;
    throw error;
  }
  return db.runTransaction(async (transaction) => {
    const reference = runRef(runId);
    const snapshot = await transaction.get(reference);
    if (!snapshot.exists || snapshot.data().ownerHash !== owner) {
      const error = new Error("Run not found.");
      error.status = 404;
      throw error;
    }
    const current = { id: snapshot.id, ...snapshot.data() };
    if (current.state !== definition.state) {
      const error = new Error("The run is no longer waiting at this confirmation boundary.");
      error.status = 409;
      throw error;
    }
    const challenge = current[definition.field];
    const errors = validateChallenge(challenge, response, definition);
    if (errors.length) {
      const error = new Error(errors.join(" "));
      error.status = 409;
      throw error;
    }
    current[definition.field] = { ...challenge, usedAt: new Date().toISOString() };
    current.state = definition.nextState;
    current.updatedAt = now();
    transaction.set(reference, current);
    return current;
  });
}

export const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "96kb", strict: true }));

app.get("/healthz", (_request, response) => {
  response.json({ status: "ok", providerMode: "hosted_browser_beta", confirmationGates: 3 });
});

app.use("/v1", apiAuthentication);

app.post("/v1/intents:compile", async (request, response) => {
  ownerFromRequest(request);
  response.json({ interpretation: await interpretIntent(request.body?.intent) });
});

app.post("/v1/extractions:shadow", async (request, response) => {
  ownerFromRequest(request);
  response.json(await extractionClient.shadow(request.body || {}));
});

app.post("/v1/capabilities:repromote", async (request, response) => {
  ownerFromRequest(request);
  const key = clean(request.body?.capabilityKey, 300);
  const reference = capabilityPauses.doc(ownerHash(key));
  const pause = await reference.get();
  if (!pause.exists) { response.status(404).json({ error: "Capability pause not found." }); return; }
  let replayEvidence;
  try {
    replayEvidence = validateHostedReplayPromotion(pause.data(), bookingExecutionPolicy, request.body?.replayReport);
  } catch (error) {
    response.status(409).json({ error: safeError(error) });
    return;
  }
  await reference.set({ ...pause.data(), status: "promoted", replayEvidence, updatedAt: now() });
  response.json({ promoted: true, capabilityKey: key });
});

app.get("/v1/runs", async (request, response) => {
  const owner = ownerFromRequest(request);
  const snapshots = await runs.where("ownerHash", "==", owner).limit(30).get();
  const documents = snapshots.docs
    .map((snapshot) => ({ id: snapshot.id, ...snapshot.data() }))
    .sort((left, right) => Number(right.updatedAt?.toMillis?.() ?? 0) - Number(left.updatedAt?.toMillis?.() ?? 0))
    .slice(0, 20)
    .map(publicRunDocument);
  response.json({ runs: documents });
});

app.post("/v1/runs", async (request, response) => {
  const owner = ownerFromRequest(request);
  const contractErrors = validateContract(request.body?.contract, bookingContractPolicy);
  const { errors: profileErrors, profile } = validateProfile(request.body?.profile);
  const errors = [...contractErrors, ...profileErrors];
  if (errors.length) {
    response.status(400).json({ error: errors.join(" ") });
    return;
  }
  const document = await createRun(owner, request.body.contract, profile);
  try {
    await enqueueSession(document.id);
  } catch (error) {
    await block(document.id, "The hosted session queue was unavailable. No provider action occurred.");
    await releaseLock(document.id);
    throw error;
  }
  response.status(202).json(publicRunDocument(document));
});

app.get("/v1/runs/:runId", async (request, response) => {
  const document = await ownedDocument(request.params.runId, ownerFromRequest(request));
  if (!document) {
    response.status(404).json({ error: "Run not found." });
    return;
  }
  response.json(publicRunDocument(document));
});

app.post("/v1/runs/:runId/confirmations/:kind", async (request, response) => {
  const document = await confirmRun(request.params.runId, ownerFromRequest(request), request.params.kind, request.body?.confirmation);
  response.json(publicRunDocument(document));
});

app.post("/v1/runs/:runId/stop", async (request, response) => {
  const owner = ownerFromRequest(request);
  const document = await ownedDocument(request.params.runId, owner);
  if (!document) {
    response.status(404).json({ error: "Run not found." });
    return;
  }
  const inFlight = {
    checkout_navigating: "The bounded checkout navigation is already in flight and cannot be reported as cancelled safely.",
    disclosing: "The authorized guest-profile disclosure is already in flight and cannot be reported as cancelled safely.",
    reservation_submitting: "The single final dispatch is already in flight and cannot be cancelled safely.",
  };
  if (inFlight[document.state]) {
    response.status(409).json({ error: inFlight[document.state] });
    return;
  }
  if (TERMINAL_STATES.has(document.state)) {
    response.json(publicRunDocument(document));
    return;
  }
  const stopped = await transition(document.id, [document.state], "stopped", (current) => {
    current.run.receipt = {
      ...current.run.receipt,
      status: "blocked",
      finalSubmissionAllowed: false,
      explanation: "The operator stopped this hosted session before final submission.",
      proof: [...current.run.receipt.proof, "Operator stop recorded before final reservation dispatch"],
    };
    current.run.events.push(event("stop", "Operator stop accepted", "No further provider action is authorized.", "blocked"));
    return current;
  });
  await releaseLock(document.id);
  response.json(publicRunDocument(stopped));
});

app.use((error, _request, response, _next) => {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  if (status >= 500) console.error(JSON.stringify({ severity: "ERROR", message: safeError(error) }));
  response.status(status).json({ error: status >= 500 ? "The hosted booking service could not complete this request." : safeError(error) });
});

const port = Number(process.env.PORT || 8080);
if (config.jobWorker) {
  if (!config.runId) throw new Error("WINDOW_RUN_ID is required for a hosted booking job execution.");
  const { runHostedSession } = await import("./browser-session.mjs");
  console.log(JSON.stringify({ severity: "INFO", message: "Window booking job started", runId: config.runId }));
  await runHostedSession({ runId: config.runId, store, dataEncryptionKey: config.dataEncryptionKey });
  console.log(JSON.stringify({ severity: "INFO", message: "Window booking job finished", runId: config.runId }));
} else if (process.env.WINDOW_FUNCTION_HANDLER !== "1") {
  app.listen(port, "0.0.0.0", () => {
    console.log(JSON.stringify({ severity: "INFO", message: `Window booking API listening on ${port}` }));
  });
}
