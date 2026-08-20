import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/effect-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console, structuredClone });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowEffectCore;
const digest = (character) => `sha256:${character.repeat(64)}`;

function effect(maxAttempts = 1) {
  return Core.createEffect({
    logicalEffectId: "effect-1",
    provider: "booking.com",
    capability: "hotel.search_and_book.v1",
    action: "guest_checkout.enter.v1",
    boundary: "checkout_navigation_only",
    requestDigest: digest("a"),
    grantDigest: digest("b"),
    maxAttempts,
  }, 0);
}

test("commits a durable checkpoint before one dispatch and deduplicates identical success proof", () => {
  const dispatching = Core.transition(effect(), { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("c") }, 1);
  assert.equal(dispatching.phase, "dispatching");
  assert.equal(dispatching.dispatchAttempts, 1);
  const succeeded = Core.transition(dispatching, { type: "PROVIDER_SUCCESS", providerReference: "checkout:https://www.booking.com/book.html", proofDigest: digest("d") }, 2);
  const duplicate = Core.transition(succeeded, { type: "PROVIDER_SUCCESS", providerReference: "checkout:https://www.booking.com/book.html", proofDigest: digest("d") }, 3);
  assert.equal(duplicate, succeeded);
  assert.equal(Core.receipt(succeeded).dispatchAttempts, 1);
});

test("possible commit becomes unknown and cannot dispatch or retry blindly", () => {
  const dispatching = Core.transition(effect(2), { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("c") }, 1);
  const unknown = Core.transition(dispatching, { type: "OUTCOME_UNCERTAIN", reason: "provider navigation timed out" }, 2);
  assert.equal(unknown.phase, "unknown");
  assert.throws(() => Core.transition(unknown, { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("e") }, 3), /Cannot dispatch/);
  assert.throws(() => Core.transition(unknown, { type: "FRESH_GRANT", requestDigest: digest("a"), grantDigest: digest("f") }, 3), /fresh grant is invalid/i);
  const reconciled = Core.transition(unknown, { type: "PROVIDER_SUCCESS", providerReference: "checkout:hold-1", proofDigest: digest("d") }, 4);
  assert.equal(reconciled.phase, "succeeded");
});

test("retry requires non-commit proof, the same request, and a fresh grant", () => {
  const dispatching = Core.transition(effect(2), { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("c") }, 1);
  const unknown = Core.transition(dispatching, { type: "OUTCOME_UNCERTAIN" }, 2);
  const retryable = Core.transition(unknown, { type: "RECONCILED_NON_COMMIT", proofDigest: digest("d") }, 3);
  assert.equal(Core.receipt(retryable).retryAllowed, true);
  assert.throws(() => Core.transition(retryable, { type: "FRESH_GRANT", requestDigest: digest("9"), grantDigest: digest("f") }, 4), /cannot mutate/);
  assert.throws(() => Core.transition(retryable, { type: "FRESH_GRANT", requestDigest: digest("a"), grantDigest: digest("b") }, 4), /reused grant/);
  const authorized = Core.transition(retryable, { type: "FRESH_GRANT", requestDigest: digest("a"), grantDigest: digest("f") }, 4);
  const secondDispatch = Core.transition(authorized, { type: "COMMIT_CHECKPOINT", checkpointDigest: digest("e") }, 5);
  assert.equal(secondDispatch.dispatchAttempts, 2);
});
