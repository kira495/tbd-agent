import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/run-lifecycle-core.js", import.meta.url), "utf8");
const context = vm.createContext({ console });
context.self = context;
context.globalThis = context;
vm.runInContext(source, context);
const Core = context.WindowRunLifecycleCore;

test("exports the single terminal-stage and live-boundary taxonomy", () => {
  assert.deepEqual(Array.from(Core.TERMINAL_STAGES).sort(), ["armed", "blocked", "checkout_ready", "prepared", "stopped", "succeeded", "unknown", "unknown_final"]);
  assert.equal(Core.liveBoundary("prepared"), "property_rate_selected");
  assert.equal(Core.liveBoundary("checkout_ready"), "guest_checkout_ready");
  assert.equal(Core.liveBoundary("armed"), "armed");
  assert.equal(Core.liveBoundary("succeeded"), "reservation_confirmed");
  assert.equal(Core.liveBoundary("reservation_submitting"), null);
  assert.equal(Core.isTerminal("unknown_final"), true);
  assert.equal(Core.isTerminal("search"), false);
});

test("provider-neutral safety cores contain no provider brand", async () => {
  const directory = new URL("../lib/", import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith("-core.js"));
  assert.ok(files.length >= 10);
  for (const name of files) {
    const text = await readFile(new URL(name, directory), "utf8");
    assert.equal(/booking/i.test(text), false, `${name} contains a provider brand`);
  }
});
