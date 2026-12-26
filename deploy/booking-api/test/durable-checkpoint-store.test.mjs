import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDurableJsonCheckpointStore } from "../durable-checkpoint-store.mjs";

test("durable checkpoint store atomically replaces private fsynced JSON", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "window-checkpoint-"));
  try {
    const output = path.join(directory, "evidence.json");
    const store = createDurableJsonCheckpointStore(output);
    await store.commit({ status: "dispatching", attempt: 1 });
    await store.commit({ status: "succeeded", attempt: 1 });
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { status: "succeeded", attempt: 1 });
    assert.equal((await stat(output)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(directory), ["evidence.json"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
