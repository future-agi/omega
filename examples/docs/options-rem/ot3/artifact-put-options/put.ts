// ArtifactPutOptions: an agent writes report.md with the toolkit's file_write tool, in its sandbox;
// the file is then kept in an artifact store. The options label the ref that put returns.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createArtifactFs,
  createFullAccessAgentToolkit,
  LocalSandbox,
  runAgent
} from "@omega/core";

export async function main(workspace: string, artifactRoot: string) {
  const { tools } = createFullAccessAgentToolkit();
  const run = await runAgent(
    {
      name: "Reporter",
      instructions: "Write the report with file_write.",
      model: "openai:gpt-4o-mini",
      tools
    },
    "Write this week's report to report.md.",
    { sandboxFactory: () => new LocalSandbox({ mode: "local", root: workspace }) }
  );

  const artifacts = createArtifactFs({ root: artifactRoot });
  const report = await readFile(join(workspace, "report.md")); // (1)
  const ref = await artifacts.put(report, {
    kind: "file", // (2)
    mediaType: "text/markdown", // (3)
    label: " Weekly report ", // (4)
    metadata: { runId: run.id, agent: "Reporter" } // (5)
  });
  const again = await artifacts.put(report, { kind: "text" }); // (6)
  return { run, ref, again, stored: await artifacts.list() };
}
