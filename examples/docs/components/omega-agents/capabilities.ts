// What a handle offers: `capabilities` lists each battery as built-in, configured or unavailable
// for that handle. A default handle next to one with every opt-in battery turned on. The echo model
// needs no key, and creating a handle starts nothing: no model call, no container, no MCP server.
import {
  createOmegaAgent,
  createOmegaAgentMemoryGate,
  dockerSandboxBackend
} from "@omega/agent-harness/agents";

export async function main(workspaceRoot = process.cwd()) {
  const plain = await createOmegaAgent({ model: "echo", workspaceRoot });
  const configured = await createOmegaAgent({
    model: "echo",
    workspaceRoot,
    approval: () => false,
    context: { compaction: true, offload: true },
    memory: { scope: "notes", gate: createOmegaAgentMemoryGate([]) },
    delegation: {
      subagents: [{ name: "reader", description: "Reads files", instructions: "Read files." }]
    },
    handoffs: { specialists: [{ name: "writer", description: "Finishes the task", instructions: "Finish the task." }] },
    mcp: { servers: [{ name: "records", command: process.execPath, args: ["records.mjs"] }] },
    sandbox: { backend: dockerSandboxBackend({ image: "alpine:3.21" }), outputDir: "out" },
    durableApprovals: true
  });
  // The default handle folds skills, MCP, forge, Studio and connectors into one unavailable row.
  const before = (name: string) =>
    plain.capabilities.find((item) => item.name === name)?.status ?? "unavailable";
  const rows = configured.capabilities.map((item) => [item.name, before(item.name), item.status]);
  console.log(`${"capability".padEnd(36)} ${"default".padEnd(12)} opted in`);
  for (const [name, off, on] of rows) console.log(`${name!.padEnd(36)} ${off!.padEnd(12)} ${on}`);
  await Promise.all([plain.close(), configured.close()]);
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
