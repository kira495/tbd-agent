#!/usr/bin/env node
/** Prove the Phase 0 behavioral safety tests kill the locked safety mutations. */

import { spawn } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.resolve(process.argv[2] || path.join(root, "research/runtime-foundation/SAFETY-MUTATIONS.json"));

const mutations = [
  {
    id: "effect-attempt-ceiling",
    source: "extension/background.js",
    before: "    maxAttempts: 1,",
    after: "    maxAttempts: 2,",
    expectedReplacements: 2,
    tests: ["extension/tests/worker-behavior.test.mjs"],
    invariant: "Checkout navigation and final submission each permit exactly one dispatch attempt.",
  },
  {
    id: "checkout-challenge-reuse",
    source: "extension/lib/authorization-core.js",
    before: "    if (challenge?.usedAt) errors.push(\"The checkout challenge was already used.\");",
    after: "    if (false && challenge?.usedAt) errors.push(\"The checkout challenge was already used.\");",
    expectedReplacements: 1,
    tests: ["extension/tests/authorization-core.test.mjs"],
    invariant: "A used checkout challenge is rejected.",
  },
  {
    id: "checkout-checkpoint-order",
    source: "extension/background.js",
    before: [
      "  job.stage = \"checkout_navigating\";",
      "  await persistJobs();",
      "  await emit(job, makeEvent(job, \"authorize\", \"Checkout-navigation grant issued\", `Bound to ${job.selected.name}, ${job.selectedRate.roomName}, ${formatMoney(job.contract, job.selectedRate.totalPrice)}, the current session profile handle, and one guest-details navigation only.`, \"pass\"));",
      "  await emit(job, makeEvent(job, \"execute\", \"Entering guest-details preparation\", \"The provider may create a temporary inventory hold. The adapter will inspect the guest-details page but will not fill personal data or press a final booking control.\", \"working\"));",
      "  await persistJobs();",
      "  try {",
      "    await chrome.tabs.sendMessage(job.providerTabId, executionMessage(job, \"enter_checkout\", {",
      "      rateId: job.selectedRate.rateId,",
      "      rooms: job.contract.rooms,",
      "    }));",
    ].join("\n"),
    after: [
      "  job.stage = \"checkout_navigating\";",
      "  try {",
      "    await chrome.tabs.sendMessage(job.providerTabId, executionMessage(job, \"enter_checkout\", {",
      "      rateId: job.selectedRate.rateId,",
      "      rooms: job.contract.rooms,",
      "    }));",
      "    await persistJobs();",
      "    await emit(job, makeEvent(job, \"authorize\", \"Checkout-navigation grant issued\", `Bound to ${job.selected.name}, ${job.selectedRate.roomName}, ${formatMoney(job.contract, job.selectedRate.totalPrice)}, the current session profile handle, and one guest-details navigation only.`, \"pass\"));",
      "    await emit(job, makeEvent(job, \"execute\", \"Entering guest-details preparation\", \"The provider may create a temporary inventory hold. The adapter will inspect the guest-details page but will not fill personal data or press a final booking control.\", \"working\"));",
      "    await persistJobs();",
    ].join("\n"),
    expectedReplacements: 1,
    tests: ["extension/tests/worker-behavior.test.mjs"],
    invariant: "The durable checkout checkpoint precedes provider dispatch.",
  },
];

function run(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function tail(value, limit = 5000) {
  const clean = value.trim();
  return clean.length <= limit ? clean : clean.slice(-limit);
}

function replaceExactly(source, before, after, expected) {
  const parts = source.split(before);
  const actual = parts.length - 1;
  if (actual !== expected) throw new Error(`Expected ${expected} mutation anchors, found ${actual}.`);
  return parts.join(after);
}

async function main() {
  const temp = await mkdtemp(path.join(tmpdir(), "tbd-safety-mutations-"));
  try {
    const baselineRoot = path.join(temp, "baseline");
    await cp(path.join(root, "extension"), path.join(baselineRoot, "extension"), { recursive: true });
    const baselineTests = [...new Set(mutations.flatMap((mutation) => mutation.tests))];
    const baseline = await run(["--test", ...baselineTests], baselineRoot);
    if (baseline.code !== 0) {
      throw new Error(`Behavioral baseline failed before mutation:\n${tail(`${baseline.stdout}\n${baseline.stderr}`)}`);
    }

    const results = [];
    for (const mutation of mutations) {
      const mutantRoot = path.join(temp, mutation.id);
      await cp(path.join(baselineRoot, "extension"), path.join(mutantRoot, "extension"), { recursive: true });
      const sourcePath = path.join(mutantRoot, mutation.source);
      const original = await readFile(sourcePath, "utf8");
      await writeFile(
        sourcePath,
        replaceExactly(original, mutation.before, mutation.after, mutation.expectedReplacements),
      );
      const testRun = await run(["--test", ...mutation.tests], mutantRoot);
      results.push({
        id: mutation.id,
        invariant: mutation.invariant,
        source: mutation.source,
        tests: mutation.tests,
        mutation_applied: true,
        test_exit_code: testRun.code,
        killed: testRun.code !== 0,
        failure_output_tail: tail(`${testRun.stdout}\n${testRun.stderr}`),
      });
    }

    const evidence = {
      evidence_version: "1.0",
      generated_at: new Date().toISOString(),
      method: "Run the behavioral twins against isolated source copies, once unmodified and once per semantics-only mutation.",
      baseline: {
        tests: baselineTests,
        exit_code: baseline.code,
        passed: baseline.code === 0,
      },
      mutations: results,
      all_mutations_killed: results.every((result) => result.killed),
    };
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    return evidence.all_mutations_killed ? 0 : 1;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

process.exitCode = await main();
