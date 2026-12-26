import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createAttendedProfileBroker } from "../attended-profile-broker.mjs";
import { preflightAttendedPackPromotion } from "../attended-pack-session.mjs";

const pack = JSON.parse(await readFile(new URL("../../../packs/calendly.com/appointment.schedule.v1/pack.json", import.meta.url), "utf8"));
const recorded = JSON.parse(await readFile(new URL("../../../packs/calendly.com/appointment.schedule.v1/fixtures/recorded.json", import.meta.url), "utf8"));
const profile = { name: "Ada Preflight", email: "ada.preflight@example.test" };

function broker() {
  return createAttendedProfileBroker(profile);
}

test("attended promotion preflight is opaque and derives states and provider proof from pack data", async () => {
  const renamed = structuredClone(pack);
  const stateNames = new Map([["details_form", "attendee_review"], ["confirmed", "provider_success"]]);
  for (const recognizer of renamed.state_recognizers) recognizer.state = stateNames.get(recognizer.state) || recognizer.state;
  for (const rule of renamed.extraction) {
    rule.state = stateNames.get(rule.state) || rule.state;
    if (rule.field === "confirmation") rule.field = "provider_receipt";
  }
  for (const step of renamed.step_graph) step.expected_state = stateNames.get(step.expected_state) || step.expected_state;
  for (const binding of renamed.action_bindings) binding.state = stateNames.get(binding.state) || binding.state;
  for (const check of renamed.cross_checks) check.state = stateNames.get(check.state) || check.state;
  renamed.proof.attended = {
    details_state: "attendee_review",
    confirmed_state: "provider_success",
    provider_reference_field: "provider_receipt",
  };

  const result = await preflightAttendedPackPromotion({ pack: renamed, contract: recorded.contract, profileBroker: broker() });
  assert.equal(result.attended.details_state, "attendee_review");
  assert.equal(result.attended.confirmed_state, "provider_success");
  assert.equal(result.attended.provider_reference_field, "provider_receipt");
  assert.equal(result.targetUrl, recorded.contract.eventUrl);
  assert.equal(JSON.stringify(result).includes(profile.name), false);
  assert.equal(JSON.stringify(result).includes(profile.email), false);
});

test("attended promotion preflight rejects authority, proof, and contract drift before navigation", async () => {
  const missingMoney = structuredClone(pack);
  const finalBinding = missingMoney.action_bindings.find((item) => item.action_id === "appointment.schedule.submit.v1");
  finalBinding.cross_checks = finalBinding.cross_checks.filter((id) => id !== "slot_price");
  await assert.rejects(
    preflightAttendedPackPromotion({ pack: missingMoney, contract: recorded.contract, profileBroker: broker() }),
    /identity and money authority/i,
  );

  const missingAttendedProof = structuredClone(pack);
  delete missingAttendedProof.proof.attended;
  await assert.rejects(
    preflightAttendedPackPromotion({ pack: missingAttendedProof, contract: recorded.contract, profileBroker: broker() }),
    /attended success proof/i,
  );

  const nondeterministicReference = structuredClone(pack);
  nondeterministicReference.extraction.find((item) => item.field === "confirmation").authority_source = "llm_fallback";
  await assert.rejects(
    preflightAttendedPackPromotion({ pack: nondeterministicReference, contract: recorded.contract, profileBroker: broker() }),
    /provider-reference extraction must be deterministic/i,
  );

  await assert.rejects(
    preflightAttendedPackPromotion({
      pack,
      contract: { ...recorded.contract, requestedStart: "not-a-date" },
      profileBroker: broker(),
    }),
    /valid date-time and IANA timezone/i,
  );

  await assert.rejects(
    preflightAttendedPackPromotion({
      pack,
      contract: { ...recorded.contract, maxTotal: 1 },
      profileBroker: broker(),
    }),
    /pack-declared expected value/i,
  );
});
