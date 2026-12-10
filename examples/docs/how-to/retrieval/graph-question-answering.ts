import { createProviderFromModel, type ModelProvider } from "@omega/core";
// These come from the package root.
import { createGraphQuestionAnswerer, type GraphQueryClient } from "@omega/core";

/** The schema shown to the model. A Neo4j client can read it itself; other graphs pass it like this. */
export const COMPANY_SCHEMA = [
  "Node labels: Person {name: STRING}, Company {name: STRING, city: STRING}",
  "Relationship types: (:Person)-[:WORKS_AT {since: INTEGER}]->(:Company)",
].join("\n");

/**
 * A stand-in graph client: it answers the one read query the scripted model writes and records every
 * statement it receives. Use `createNeo4jQueryClient` (or any `{ run(statement, parameters) }`) for a real graph.
 */
export function recordingGraph(): GraphQueryClient & { readonly statements: string[] } {
  const statements: string[] = [];
  return {
    statements,
    async run(statement) {
      statements.push(statement);
      if (statement.includes(":WORKS_AT]->(c:Company {name: 'Acme'})")) {
        return { fields: ["name", "since"], values: [["Ada", 2019], ["Grace", 2021]] };
      }
      return { fields: [], values: [] };
    },
  };
}

/** Build the chain over a graph client. */
export function createCompanyAnswerer(client: GraphQueryClient, model: ModelProvider) {
  return createGraphQuestionAnswerer({
    client, // (1)
    model, // (2)
    dialect: "memgraph",
    schema: COMPANY_SCHEMA, // (3) required unless the dialect is neo4j
    maxRows: 20, // (4) rows kept from the result
    maxAttempts: 2, // (5) a refused or failed statement gets one retry
  });
}

/** Ask one question and print the checked statement, the rows and the answer. */
export async function main(model: ModelProvider, question = "Who works at Acme, and since when?") {
  const qa = createCompanyAnswerer(recordingGraph(), model);
  const result = await qa.ask(question);
  console.log(`cypher: ${JSON.stringify(result.cypher)}`);
  console.log(`rows: ${JSON.stringify(result.rows)}`);
  console.log(`answer: ${result.answer}`);
  console.log(`attempts: ${result.attempts}`);
  return result;
}

/** Uses OPENAI_API_KEY; the test replays scripted replies instead. */
if (process.argv[1] === import.meta.filename) await main(createProviderFromModel("openai:gpt-4o-mini"));
