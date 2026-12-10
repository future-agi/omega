// ArtifactFsConfig: `createArtifactFs({ root, maxContentBytes })` opens a content-addressed store in a
// directory. Every file is named by its SHA-256, and maxContentBytes caps what one put or get moves.
import { join, relative } from "node:path";
import { ArtifactFsError, createArtifactFs } from "@omega/core";

export async function main(base: string) {
  const lines: string[] = [];
  const code = (error: unknown) => (error as ArtifactFsError).code;
  const store = createArtifactFs({
    root: join(base, "artifacts"), // (1)
    maxContentBytes: 1_024 // (2)
  });
  const note = await store.put("Deploy at 09:00.", { kind: "text" });
  lines.push(`stored at ${relative(base, store.location(note))}`);

  const big = "x".repeat(2_048);
  await store
    .put(big, { kind: "text" })
    .catch((error) => lines.push(`put 2048 bytes: ${code(error)}`));
  const roomy = createArtifactFs({ root: join(base, "artifacts") }); // (3)
  const bigRef = await roomy.put(big, { kind: "text" });
  await store.get(bigRef).catch((error) => lines.push(`get 2048 bytes: ${code(error)}`)); // (4)
  lines.push(`the default store reads it: ${(await roomy.get(bigRef)).length} bytes`);

  for (const config of [{ root: " " }, { root: base, maxContentBytes: 0 }]) {
    try {
      createArtifactFs(config);
    } catch (error) {
      lines.push(`${JSON.stringify(config).replace(base, "<base>")}: ${code(error)}`); // (5)
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) {
  const { mkdtemp, realpath, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-artifacts-")));
  await main(base).finally(() => rm(base, { recursive: true, force: true }));
}
