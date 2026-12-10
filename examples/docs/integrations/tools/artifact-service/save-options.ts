// ArtifactSaveOptions: `mimeType` overrides the part's type; without it the type comes from the
// part, then text/plain for text and application/octet-stream for bytes. A blank value throws.
import { join } from "node:path";
import { ArtifactService, createArtifactFs } from "@omega/core";

export async function main(base: string) {
  const artifacts = new ArtifactService(createArtifactFs({ root: join(base, "artifacts") }));
  const scope = { appName: "reports", sessionId: "s-1" };
  const csv = "region,total\nnorth,42\n";

  await artifacts.save(scope, "plain.txt", { type: "text", text: csv });
  await artifacts.save(scope, "totals.csv", { type: "text", text: csv }, { mimeType: "text/csv" });
  await artifacts.save(scope, "raw.bin", new TextEncoder().encode(csv));

  const lines: string[] = [];
  for (const name of await artifacts.listFilenames(scope)) {
    const loaded = await artifacts.load(scope, name);
    lines.push(`${name}: ${loaded?.mimeType}`);
  }
  await artifacts
    .save(scope, "blank.txt", { type: "text", text: csv }, { mimeType: " " })
    .catch((error: Error) => lines.push(`mimeType " ": ${error.message}`));
  const versions = await artifacts.listVersions(scope, "blank.txt");
  lines.push(`after the failed save: ${JSON.stringify(versions)}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
