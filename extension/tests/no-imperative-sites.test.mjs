import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../", import.meta.url);

async function filesUnder(directory, options = {}) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const url = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, directory);
    if (options.skip?.(url)) continue;
    if (entry.isDirectory()) files.push(...await filesUnder(url, options));
    else files.push(url);
  }
  return files;
}

async function registeredProviders() {
  const providers = [];
  const packs = new URL("packs/", root);
  for (const provider of await readdir(packs, { withFileTypes: true })) {
    if (!provider.isDirectory() || ["runtime", "schemas"].includes(provider.name)) continue;
    for (const capability of await readdir(new URL(`${provider.name}/`, packs), { withFileTypes: true })) {
      if (!capability.isDirectory()) continue;
      const pack = JSON.parse(await readFile(new URL(`${provider.name}/${capability.name}/pack.json`, packs), "utf8"));
      providers.push(pack.provider.toLowerCase());
    }
  }
  return Array.from(new Set(providers));
}

test("registered provider hostnames exist only in data projections and vertical artifacts", async () => {
  const providers = await registeredProviders();
  assert.ok(providers.length >= 3);
  const targets = [
    new URL("extension/background.js", root),
    ...await filesUnder(new URL("extension/lib/", root)),
    ...await filesUnder(new URL("extension/content/", root)),
    ...await filesUnder(new URL("packs/runtime/", root)),
    ...await filesUnder(new URL("web/lib/", root), { skip: (url) => url.pathname.includes("/web/lib/verticals/") }),
  ];
  for (const target of targets) {
    const source = (await readFile(target, "utf8")).toLowerCase();
    for (const provider of providers) {
      assert.equal(source.includes(provider), false, `${target.pathname} contains provider hostname ${provider}`);
    }
  }
});

test("the retired provider-module directory contains no imperative modules", async () => {
  const entries = await readdir(new URL("extension/providers/", root), { withFileTypes: true }).catch(() => []);
  assert.deepEqual(entries.map((entry) => entry.name), []);
});

test("volatile lodging selectors are read from pack data, not imperative runtime source", async () => {
  const pack = JSON.parse(await readFile(new URL("packs/booking.com/hotel.search_and_book.v1/pack.json", root), "utf8"));
  const runtime = await readFile(new URL("extension/content/lodging-runtime.js", root), "utf8");
  const volatile = Object.values(pack.vertical_config.selectors).filter((value) => value.includes("["));
  assert.ok(volatile.length >= 10);
  for (const selector of volatile) {
    assert.equal(runtime.includes(selector), false, `lodging runtime embeds volatile selector ${selector}`);
  }
  assert.doesNotMatch(runtime, /data-testid|data-block-id|input\[name|select\[name/);
});
