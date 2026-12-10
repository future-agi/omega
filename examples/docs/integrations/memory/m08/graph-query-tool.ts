// Let an agent read a graph you already keep in Neo4j: a tool that runs one fixed, read-only Cypher
// statement, with the model's input bound as a parameter.
import { runAgent, tool } from "@omega/core";
import { createNeo4jQueryClient, type Neo4jQueryClient } from "@omega/memory";

const LED_BY = "MATCH (:Person {name: $name})-[:LEADS]->(p:Project) RETURN p.name AS project";

export function projectsLedBy(neo4j: Neo4jQueryClient) {
  return tool({
    name: "projects_led_by",
    description: "The projects a person leads, from the company graph.",
    inputSchema: { name: "string" },
    annotations: { readOnly: true }, // (1)
    execute: async ({ name }: { name: string }) => {
      const { values } = await neo4j.run(LED_BY, { name }); // (2)
      return { name, projects: values.map(([project]) => String(project)) };
    }
  });
}

export async function main() {
  const neo4j = createNeo4jQueryClient({ url: "http://127.0.0.1:7474" }); // (3)
  return runAgent(
    {
      name: "Org chart",
      instructions: "Answer from the company graph, in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [projectsLedBy(neo4j)]
    },
    "Which projects does Priya Raman lead?"
  );
}

if (process.argv[1] === import.meta.filename) console.log((await main()).content);
