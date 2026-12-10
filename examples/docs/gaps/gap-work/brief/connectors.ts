// The connector catalog: channels, tools, model routes and automations an agent can be built from.
// Each entry says whether it ships. A kit turns a list of them into an agent spec, a workflow and the
// files for its workspace, and gives the agent only the tools that have an executor.
import { createPersonalAgentKit, listOmegaConnectors, resolveOmegaConnectors } from "@omega/core";

export async function main() {
  const kinds = [
    "channel", "tool", "model", "automation", "realtime", "workspace", "integration"
  ] as const;
  for (const kind of kinds) {
    const all = listOmegaConnectors({ kind });
    const count = (status: string) => all.filter((connector) => connector.status === status).length;
    console.log(`${kind}: ${all.length} connectors ` +
      `(${count("available")} available, ${count("partial")} partial, ${count("planned")} planned)`);
  }
  const picked = resolveOmegaConnectors(["channel.webchat", "tool.web-search", "tool.files"]);
  for (const connector of picked) {
    console.log(`picked ${connector.id}: ${connector.status}, risk ${connector.risk}, ` +
      `auth ${connector.auth.join("/")}`);
  }
  try {
    resolveOmegaConnectors(["tool.teleport"]);
  } catch (error) {
    console.log((error as Error).message);
  }

  const kit = createPersonalAgentKit({
    id: "desk_helper",
    model: "echo",
    connectors: picked.map((connector) => connector.id)
  });
  console.log(`agent tools: ${kit.agent.tools?.join(", ")}`);
  const planned = kit.connectors.flatMap((connector) => connector.plannedTools ?? []);
  console.log(`planned, not given to the agent: ${planned.join(", ")}`);
  console.log(`sandbox network: ${kit.agent.sandbox?.network}`);
  console.log(`workflow: ${kit.workflow.nodes.map((node) => node.kind).join(" -> ")}`);
  const files = kit.bootstrapFiles.filter((file) => file.required).map((file) => file.path);
  console.log(`workspace files: ${files.join(", ")}`);
  return kit;
}

if (process.argv[1] === import.meta.filename) await main();
