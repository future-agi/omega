// LoadedArtifact: load returns { version, bytes, mimeType, ref } for the latest version, or for the
// exact version asked for, and undefined when that filename or version does not exist.
import { join } from "node:path";
import { ArtifactService, createArtifactFs } from "@omega/core";

export async function main(base: string) {
  const artifacts = new ArtifactService(createArtifactFs({ root: join(base, "artifacts") }));
  const scope = { appName: "reports", sessionId: "s-1" };

  await artifacts.save(scope, "plan.md", { type: "text", text: "Draft" });
  await artifacts.save(scope, "plan.md", { type: "text", text: "Final" }, {
    mimeType: "text/markdown"
  });

  const latest = await artifacts.load(scope, "plan.md");
  const first = await artifacts.load(scope, "plan.md", 0);
  const text = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);
  const lines = [
    `latest: version ${latest?.version}, ${latest?.mimeType}, "${text(latest?.bytes)}"`,
    `version 0: ${first?.mimeType}, "${text(first?.bytes)}"`,
    `ref: ${latest?.ref.id.slice(0, 19)}…, ${latest?.ref.sizeBytes} bytes`,
    `version 7: ${await artifacts.load(scope, "plan.md", 7)}`,
    `missing.md: ${await artifacts.load(scope, "missing.md")}`
  ];
  await artifacts.delete(scope, "plan.md");
  lines.push(`after delete: ${await artifacts.load(scope, "plan.md")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
