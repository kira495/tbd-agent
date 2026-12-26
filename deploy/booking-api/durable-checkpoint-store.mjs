import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export function createDurableJsonCheckpointStore(outputFile) {
  const output = path.resolve(String(outputFile || ""));
  if (!String(outputFile || "").trim()) throw new Error("A checkpoint output path is required.");
  return Object.freeze({
    output,
    async commit(evidence) {
      const directory = path.dirname(output);
      const temporary = `${output}.tmp-${process.pid}-${randomUUID()}`;
      await mkdir(directory, { recursive: true });
      let handle;
      try {
        handle = await open(temporary, "wx", 0o600);
        await handle.writeFile(`${JSON.stringify(evidence, null, 2)}\n`);
        await handle.sync();
        await handle.close();
        handle = null;
        await rename(temporary, output);
        await chmod(output, 0o600);
        const directoryHandle = await open(directory, "r");
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        await unlink(temporary).catch(() => {});
        throw error;
      }
    },
  });
}
