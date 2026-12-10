// DefineTeamOptions: id, name, agents, description, version and metadata. defineTeam returns a
// plain workflow graph: an input node, one agent node per agent in the order given, and a final
// node.
import { agent, defineTeam } from "@omega/core";

export async function main() {
  const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", tools: [] });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", tools: [] });
  const team = defineTeam({
    name: "Changelog Team", // (1)
    agents: [planner, writer], // (2)
    description: "Plans and writes a changelog entry.", handoff: "previous",
    version: "2",
    metadata: { owner: "docs" } // (3)
  });
  const named = defineTeam({ id: "changelog-v2", name: "Changelog", agents: [planner, writer], handoff: "previous" });
  let empty = "";
  try {
    defineTeam({ name: "Nobody", agents: [] });
  } catch (error) {
    empty = (error as Error).message;
  }
  return {
    id: team.id,
    namedId: named.id,
    nodes: team.nodes.map((node) => {
      const from = node.config?.inputFrom;
      return from ? `${node.id} <- ${String(from)}` : node.id;
    }),
    edges: team.edges.map((edge) => `${edge.source} -> ${edge.target}`),
    labels: { description: team.description, version: team.version, owner: team.metadata?.owner },
    empty
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
