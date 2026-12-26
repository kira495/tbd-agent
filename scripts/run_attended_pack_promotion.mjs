#!/usr/bin/env node
/** Run one user-present prepared→supervised promotion candidate from pack data. */

import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { createRequire } from "node:module";

import { runAttendedPackPromotion } from "../deploy/booking-api/attended-pack-session.mjs";
import { createAttendedProfileBroker } from "../deploy/booking-api/attended-profile-broker.mjs";
import { createDurableJsonCheckpointStore } from "../deploy/booking-api/durable-checkpoint-store.mjs";

function argumentsFor(values) {
  const output = {};
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    if (!key?.startsWith("--") || values[index + 1] === undefined) throw new Error("Arguments must be --name value pairs.");
    output[key.slice(2)] = values[index + 1];
  }
  return output;
}

const args = argumentsFor(process.argv.slice(2));
for (const required of ["pack", "contract", "profile", "output"]) {
  if (!args[required]) throw new Error(`--${required} is required.`);
}

const [pack, contract, profile] = await Promise.all([
  readFile(args.pack, "utf8").then(JSON.parse),
  readFile(args.contract, "utf8").then(JSON.parse),
  readFile(args.profile, "utf8").then(JSON.parse),
]);
const output = path.resolve(args.output);
const require = createRequire(import.meta.url);
const { chromium } = require("../deploy/booking-api/node_modules/playwright");
const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });

async function confirm({ kind, challenge }) {
  const phrase = `CONFIRM ${kind.toUpperCase()} ${challenge.digest.slice(-8)}`;
  process.stdout.write(`${JSON.stringify({
    kind,
    action: challenge.action,
    boundary: challenge.boundary,
    expiresAt: challenge.expiresAt,
    summary: challenge.summary,
  }, null, 2)}\n`);
  const answer = await terminal.question(`Type ${phrase} to accept this exact one-use boundary: `);
  return { accepted: answer.trim() === phrase, digest: challenge.digest, nonce: challenge.nonce };
}

const checkpointStore = createDurableJsonCheckpointStore(output);
const profileBroker = createAttendedProfileBroker(profile);

let browser;
try {
  browser = await chromium.launch({
    headless: false,
    ...(args.executable || process.env.WINDOW_BROWSER_EXECUTABLE ? { executablePath: args.executable || process.env.WINDOW_BROWSER_EXECUTABLE } : {}),
  });
  const context = await browser.newContext({ locale: "en-GB", timezoneId: contract.timezone || "Asia/Kolkata" });
  const page = await context.newPage();
  process.stdout.write("The exact event page will open. Select the reviewed slot manually; the harness will stop at the details form before requesting disclosure.\n");
  const evidence = await runAttendedPackPromotion({ page, pack, contract, profileBroker, confirm, checkpointStore });
  process.stdout.write(`${JSON.stringify({ status: evidence.status, effect: evidence.effect, output }, null, 2)}\n`);
} finally {
  terminal.close();
  if (browser) await browser.close().catch(() => {});
}
