#!/usr/bin/env node
// Mechanical checked-in projection for extension content-script loading.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const [input, output, symbol, interpreter] = process.argv.slice(2);
if (!input || !output || !symbol || !interpreter) {
  throw new Error("usage: generate_extension_pack.mjs <pack.json> <output.js> <SymbolStem> <interpreter>");
}
const pack = JSON.parse(await readFile(input, "utf8"));
const lower = symbol[0].toLowerCase() + symbol.slice(1);
const source = `(function install${symbol}PackProjection(globalScope) {
  "use strict";

  const pack = Object.freeze(${JSON.stringify(pack, null, 2)});
  const manifest = Object.freeze(globalScope.WindowSitePackCore.toManifest(pack, {
    interpreter: ${JSON.stringify(interpreter)},
    packPath: ${JSON.stringify(path.relative(process.cwd(), input))},
  }));
  globalScope.Window${symbol}Pack = pack;
  globalScope.Window${symbol}CapabilityManifest = manifest;
  globalScope.WindowActiveCapabilityManifest = manifest;
})(typeof self === "undefined" ? globalThis : self);
`;
await writeFile(output, source);
console.log(`projected ${input} -> ${output} (${lower})`);
