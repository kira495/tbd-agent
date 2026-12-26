import assert from "node:assert/strict";
import test from "node:test";
import {
  candidateDisplay,
  capabilityFor,
  compileInterpretedIntent,
  compileStandingIntent,
  listCapabilityOptions,
  promotionAllowsLive,
  type ProviderCapabilityAdapter,
  registerCapabilityArtifact,
  runAutonomously,
} from "../lib/window-engine";

const hotelIntent = "Book me a 4-star hotel in Tokyo near Shinjuku for 2 adults and 1 room, October 12 to 15, 2026, under ₹18,000 per night. Free cancellation, no prepayment, pay at the property, breakfast included, guest rating above 8.5. Choose the best match and complete it.";
const appointmentIntent = "Schedule me a product consultation on calendly.com for 30 minutes on October 20, 2026 at 3 PM India time. It must be free. Choose the exact match and complete it.";
const attendedAppointmentIntent = "Schedule me a product consultation at https://calendly.com/window-test/product-consultation for 30 minutes on October 20, 2026 at 3 PM India time. It must be free. Choose the exact match and complete it.";

test("compiles the structured mind-layer result without regex field loss", () => {
  const intent = "book me a hotel in Riga Latvia from sept 2 to sept 3 below $50 per night with free cancellation and no advance pre payment for one adult, balcony if possible and at least 3 star";
  const contract = compileInterpretedIntent(intent, {
    kind: "lodging",
    fields: {
      destination: "Riga, Latvia", area: "", checkIn: "2027-09-02", checkOut: "2027-09-03",
      adults: 1, rooms: 1, currency: "USD", maxNightly: 50, minStars: 3, minRating: 0,
      breakfast: "unspecified", freeCancellation: "required", payAtProperty: "required", authorityRequested: true,
      preferences: ["balcony"], unhandled: [], assumptions: ["Defaulted rooms to 1 because one adult was stated."],
    },
  });
  assert.equal(contract.kind, "hotel");
  if (contract.kind !== "hotel") return;
  assert.equal(contract.destination, "Riga, Latvia");
  assert.equal(contract.nights, 1);
  assert.equal(contract.adults, 1);
  assert.equal(contract.rooms, 1);
  assert.equal(contract.currency, "USD");
  assert.equal(contract.maxNightly, 50);
  assert.equal(contract.maxTotal, 50);
  assert.equal(contract.minStars, 3);
  assert.equal(contract.ready, true);
  assert.deepEqual(contract.preferences.map((preference) => preference.taxonomyId), ["balcony"]);
});

test("compiles the scheduling mind envelope into the exact attended target", () => {
  const contract = compileInterpretedIntent(attendedAppointmentIntent, {
    kind: "scheduling",
    fields: {
      service: "Product consultation", eventUrl: "https://calendly.com/window-test/product-consultation",
      requestedStart: "2026-10-20T09:30:00.000Z", durationMinutes: 30, timezone: "Asia/Kolkata",
      maxTotal: 0, freeOnly: true, meetingType: "video", authorityRequested: true,
      preferences: [], unhandled: [], assumptions: [],
    },
  });
  assert.equal(contract.kind, "appointment");
  if (contract.kind !== "appointment") assert.fail("Expected an appointment contract.");
  assert.equal(contract.eventUrl, "https://calendly.com/window-test/product-consultation");
  assert.equal(contract.maxTotal, 0);
  assert.equal(contract.ready, true);
});

test("registers independently promoted hotel and scheduling capabilities", () => {
  const options = listCapabilityOptions();
  assert.deepEqual(options.map((item) => item.key), [
    "booking.com/hotel.search_and_book.v1",
    "calendly.com/appointment.schedule.v1",
  ]);
  assert.equal(options[0].promotionLevel, "supervised");
  assert.equal(options[1].promotionLevel, "prepared");
  assert.equal(promotionAllowsLive("prepared"), true);
  assert.equal(promotionAllowsLive("observed"), false);
});

test("auto-detects and compiles the Booking contract without changing its live schema", () => {
  const contract = compileStandingIntent(hotelIntent);
  assert.equal(contract.kind, "hotel");
  assert.equal(contract.ready, true);
  assert.equal(contract.provider, "booking.com");
  assert.equal(contract.capability, "hotel.search_and_book.v1");
  if (contract.kind !== "hotel") assert.fail("Expected a hotel contract.");
  assert.equal(contract.checkIn, "2026-10-12");
  assert.equal(contract.maxNightly, 18000);
  assert.equal(contract.maxTotal, 54000);
  assert.equal(contract.requireFreeCancellation, true);
  assert.equal(contract.requirePayAtProperty, true);
  assert.equal(capabilityFor(contract)?.promotionLevel, "supervised");
  assert.throws(() => runAutonomously(contract, "live"), /promoted browser bridge/);
});

test("runs a structurally different appointment effect through the same autonomous UI engine", () => {
  const contract = compileStandingIntent(appointmentIntent);
  assert.equal(contract.kind, "appointment");
  assert.equal(contract.ready, true);
  assert.equal(contract.provider, "calendly.com");
  if (contract.kind !== "appointment") assert.fail("Expected an appointment contract.");
  assert.equal(contract.requestedStart, "2026-10-20T09:30:00.000Z");
  assert.equal(contract.durationMinutes, 30);
  const run = runAutonomously(contract, "rehearsal", "none");
  assert.equal(run.receipt.status, "simulated_success");
  assert.match(run.receipt.providerReference || "", /^CAL-SIM-/);
  assert.equal(run.receipt.chargedAmount, 0);
  assert.equal(run.candidates.filter((candidate) => candidate.eligible).length, 1);
  assert.match(candidateDisplay(run.receipt.selected!).subtitle, /30 min/);
});

test("binds an exact attended Calendly event URL without granting final submit", () => {
  const contract = compileStandingIntent(attendedAppointmentIntent);
  assert.equal(contract.kind, "appointment");
  if (contract.kind !== "appointment") assert.fail("Expected an appointment contract.");
  assert.equal(contract.eventUrl, "https://calendly.com/window-test/product-consultation");
  assert.equal(contract.ready, true);
  assert.throws(() => runAutonomously(contract, "live"), /promoted browser bridge/);
});

test("scheduling deduplicates, reconciles ambiguous commit, and fails closed on price drift", () => {
  const contract = compileStandingIntent(appointmentIntent);
  const duplicate = runAutonomously(contract, "rehearsal", "duplicate_event");
  assert.equal(duplicate.candidates.length, 3);
  const timeout = runAutonomously(contract, "rehearsal", "commit_timeout");
  assert.equal(timeout.receipt.status, "unknown_reconciled");
  assert.match(timeout.events.map((event) => event.detail).join(" "), /second appointment was not dispatched/i);
  const drift = runAutonomously(contract, "rehearsal", "price_drift");
  assert.equal(drift.receipt.status, "blocked");
  assert.equal(drift.receipt.providerReference, null);
  assert.equal(drift.receipt.chargedAmount, 0);
});

test("quarantines unknown websites and prevents rehearsal-only adapters from entering live mode", () => {
  const unknown = compileStandingIntent("Buy the best red bicycle on unknown-shop.example and complete it under ₹20,000.");
  assert.equal(unknown.kind, "unsupported");
  assert.equal(unknown.provider, "unknown-shop.example");
  assert.equal(unknown.ready, false);
  assert.match(unknown.validationErrors.join(" "), /remains quarantined/);
  const appointment = compileStandingIntent(appointmentIntent);
  assert.throws(() => runAutonomously(appointment, "live"), /promoted browser bridge/);
});

test("adds a third vertical as one capability artifact without a core dispatch branch", () => {
  const provider = "scheduler.example";
  const capability = "appointment.schedule.v1";
  const adapter: ProviderCapabilityAdapter = {
    provider,
    capability,
    observe(contract) {
      if (contract.kind !== "appointment") throw new Error("Expected an appointment contract.");
      return [{
        id: "scheduler-slot-1", kind: "appointment" as const, name: "Exact consultation", hostName: "Example Host",
        startAt: contract.requestedStart, durationMinutes: contract.durationMinutes, timezone: contract.timezone,
        totalPrice: 0, meetingType: contract.meetingType, score: 100, eligible: true, rejectionReasons: [],
      }];
    },
    execute(contract, candidates, mode, fault) {
      const selected = candidates[0];
      return {
        id: "run_scheduler_fixture", contract, mode, fault, candidates,
        events: [{ id: "e1", stage: "verify" as const, title: "Provider proof accepted", detail: "Exact slot proof matched.", tone: "pass" as const }],
        receipt: {
          runId: "run_scheduler_fixture", intentId: contract.id, status: "simulated_success" as const, provider, mode,
          selected, chargedAmount: 0, providerReference: "SCH-SIM-001", grantDigest: "grant_scheduler_fixture",
          proof: ["exact slot", "provider reference"], explanation: "Fixture capability completed.",
        },
      };
    },
  };
  const artifact = {
    provider,
    capability,
    label: "Scheduler example · appointment",
    vertical: "consulting",
    promotionLevel: "prepared" as const,
    interpretationSchema: { kind: "consulting", parse: (fields: unknown) => fields as Record<string, unknown> },
    compileInterpretation: (intent: string) => ({ ...compileStandingIntent(intent, "calendly.com/appointment.schedule.v1"), provider, capability }),
    example: "Schedule a free 30 minute consultation on scheduler.example on October 20, 2026 at 3 PM India time.",
    detect: (intent: string) => intent.includes(provider),
    compile: (intent: string) => ({ ...compileStandingIntent(intent, "calendly.com/appointment.schedule.v1"), provider, capability }),
    adapter,
  };
  registerCapabilityArtifact(artifact);
  assert.throws(() => registerCapabilityArtifact(artifact), /Duplicate capability artifact/);

  const contract = compileStandingIntent("Schedule a free 30 minute consultation on scheduler.example on October 20, 2026 at 3 PM India time and complete it.");
  assert.equal(contract.provider, provider);
  assert.equal(contract.kind, "appointment");
  assert.equal(capabilityFor(contract)?.label, "Scheduler example · appointment");
  assert.equal(runAutonomously(contract, "rehearsal").receipt.providerReference, "SCH-SIM-001");
  const interpreted = compileInterpretedIntent(artifact.example, { kind: "consulting", fields: {} }, `${provider}/${capability}`);
  assert.equal(interpreted.provider, provider);
  assert.equal(runAutonomously(interpreted, "rehearsal").receipt.providerReference, "SCH-SIM-001");
});

const richHotelIntent = "Book me a hotel in Tokyo near Shinjuku with a balcony and nice reviews, grommet-certified, ideally a rooftop onsen, for 2 adults and 1 room, October 12 to 15, 2026, under ₹17,000 per night. Free cancellation, no prepayment, pay at the property. Choose the best match and complete it.";
const baselineHotelIntent = "Book me a hotel in Tokyo near Shinjuku for 2 adults and 1 room, October 12 to 15, 2026, under ₹17,000 per night. Free cancellation, no prepayment, pay at the property. Choose the best match and complete it.";

test("treats free cancellation and no-prepayment as hard typed constraints", () => {
  const missingPayment = compileStandingIntent("Book me a hotel in Tokyo for 1 adult and 1 room, October 12 to 13, 2026, under ₹20,000 per night. Free cancellation. Complete it.");
  assert.equal(missingPayment.ready, false);
  assert.match(missingPayment.validationErrors.join(" "), /no prepayment|pay at/i);
  const run = runAutonomously(compileStandingIntent(baselineHotelIntent), "rehearsal");
  const advancePayment = run.candidates.find((candidate) => candidate.id === "bkg-802");
  assert.equal(advancePayment?.eligible, false);
  assert.match(advancePayment?.rejectionReasons.join(" ") || "", /pay-at-property/i);
});

test("accounts for every intent clause: typed field, soft preference, or explicit unhandled", () => {
  const contract = compileStandingIntent(richHotelIntent);
  if (contract.kind !== "hotel") assert.fail("Expected a hotel contract.");
  assert.equal(contract.ready, true);
  assert.deepEqual(contract.preferences.map((preference) => preference.taxonomyId), ["balcony", "high_rating", null]);
  assert.deepEqual(contract.preferences.map((preference) => preference.text), ["balcony", "nice reviews", "rooftop onsen"]);
  assert.deepEqual(contract.unhandled, ["grommet-certified"]);
  // Soft wording never leaks into the hard layer.
  assert.equal(contract.minRating, 0);
  assert.equal(contract.maxNightly, 17000);
  // Fully-parsed intents stay fully accounted, with nothing left over.
  const plain = compileStandingIntent(hotelIntent);
  assert.deepEqual(plain.preferences, []);
  assert.deepEqual(plain.unhandled, []);
  const appointment = compileStandingIntent(appointmentIntent);
  assert.deepEqual(appointment.preferences, []);
  assert.deepEqual(appointment.unhandled, []);
});

test("soft preferences rank eligible candidates without gating eligibility", () => {
  const baseline = runAutonomously(compileStandingIntent(baselineHotelIntent), "rehearsal");
  const preferred = runAutonomously(compileStandingIntent(richHotelIntent), "rehearsal");
  assert.equal(baseline.receipt.selected?.id, "bkg-803");
  assert.equal(preferred.receipt.selected?.id, "bkg-801");
  assert.equal(
    baseline.candidates.filter((candidate) => candidate.eligible).length,
    preferred.candidates.filter((candidate) => candidate.eligible).length,
  );
  const noEvidence = preferred.candidates.find((candidate) => candidate.id === "bkg-804");
  assert.equal(noEvidence?.preferenceResults?.find((result) => result.id === "balcony")?.status, "unverifiable");
  assert.match(preferred.events[1].detail, /soft preference/);
});

test("receipts explain the pick through the preference summary", () => {
  const run = runAutonomously(compileStandingIntent(richHotelIntent), "rehearsal");
  assert.deepEqual(run.receipt.preferenceSummary?.satisfied, ["balcony", "nice reviews"]);
  assert.deepEqual(run.receipt.preferenceSummary?.unsatisfied, []);
  assert.deepEqual(run.receipt.preferenceSummary?.unverifiable, ["rooftop onsen"]);
  const blocked = runAutonomously(compileStandingIntent(richHotelIntent), "rehearsal", "schema_drift");
  assert.equal(blocked.receipt.preferenceSummary, undefined);
});
