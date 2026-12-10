// ArtifactServiceOptions: `catalog: "auto"` persists the filename/version catalog beside a local
// store's root, so a new service instance sees earlier saves; `"memory"` keeps it per instance.
import { join } from "node:path";
import { ArtifactService, createArtifactFs } from "@omega/core";

export async function main(base: string) {
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const scope = { appName: "reports", userId: "ada", sessionId: "s-1" };

  const first = new ArtifactService(store); // catalog: "auto"
  await first.save(scope, "summary.md", { type: "text", text: "# Week 38" });
  const reopened = new ArtifactService(store);
  const scratch = new ArtifactService(store, { catalog: "memory" });

  const lines = [
    `auto, new instance: ${JSON.stringify(await reopened.listFilenames(scope))}`,
    `memory, new instance: ${JSON.stringify(await scratch.listFilenames(scope))}`
  ];
  try {
    new ArtifactService(store, { catalog: "disk" as "auto" });
  } catch (error) {
    lines.push(`catalog "disk": ${(error as Error).message}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
