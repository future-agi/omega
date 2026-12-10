// Record what each run was given: a file-backed context registry keeps one record per run, and two
// records can be compared.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agent,
  compareContextVersionRepair,
  createOmega,
  createProviderFromModel,
  diffContextVersionRecords,
  FileContextVersionRegistry,
  InMemoryMemoryStore
} from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const remember = (content: string) =>
    memory.put({ scope: "user", ownerId: "ada", content, tags: [], importance: 0.8 });
  await remember("Ada wants a window seat.");
  const dir = await mkdtemp(join(tmpdir(), "omega-contexts-"));
  const contextVersions = new FileContextVersionRegistry(join(dir, "contexts.json")); // (1)

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory,
    contextVersions,
    contextCapture: "rendered", // (2)
    agents: [
      agent({
        name: "Seats",
        instructions: "Pick a seat for the traveller.",
        model: "openai:gpt-4o-mini",
        memory: { enabled: true, scopes: ["user"], topK: 3 }
      })
    ]
  });
  const first = await app.run("Pick a seat for me.", { userId: "ada" });
  await remember("Ada needs a seat near the front.");
  const second = await app.run("Pick a seat for me.", { userId: "ada" });

  const [before] = await contextVersions.list({ runId: first.id }); // (3)
  const [after] = await contextVersions.list({ runId: second.id });
  const diff = diffContextVersionRecords(before!, after!); // (4)
  const comparison = compareContextVersionRepair(before!, after!);
  return { before: before!, after: after!, diff, comparison, file: join(dir, "contexts.json") };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
