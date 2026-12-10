// The options of the optional Sandbox file operations: listEntries, listEntriesBounded, moveFile and
// copyFile, and deleteDirectory. LocalSandbox implements each of them.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

const attempt = (work: Promise<unknown>) =>
  work.then(() => "done", (error: NodeJS.ErrnoException) => error.code ?? error.message);

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-files-"));
  const sandbox = new LocalSandbox({ mode: "local", root });
  try {
    for (const name of ["d.log", "b.log", "a.log", "c.log"]) await sandbox.writeFile(`logs/${name}`, name);

    const listed = await sandbox.listEntries("logs", { maxFileMetadataEntries: 1 }); // (1)
    const sized = listed.filter((entry) => entry.size !== undefined).map((entry) => entry.name);
    const bounded = await sandbox.listEntriesBounded("logs", { maxEntries: 2 }); // (2)
    const refused = await attempt(sandbox.moveFile("logs/a.log", "logs/b.log")); // (3)
    const replaced = await attempt(sandbox.moveFile("logs/a.log", "logs/b.log", { overwrite: true }));
    const kept = await attempt(sandbox.deleteDirectory("logs")); // (4)
    const removed = await attempt(sandbox.deleteDirectory("logs", { recursive: true }));

    console.log(`listEntries:        ${listed.length} entries, size loaded for ${sized.join(", ")}`);
    const names = bounded.entries.map((entry) => entry.name).join(", ");
    console.log(`listEntriesBounded: ${names}; truncated=${bounded.truncated}, total ${bounded.totalEntries}`);
    console.log(`moveFile:           ${refused.split(" (")[0]}; with overwrite: ${replaced}`);
    console.log(`deleteDirectory:    ${kept}; with recursive: ${removed}`);
    return { listed, bounded, refused, replaced, kept, removed };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
