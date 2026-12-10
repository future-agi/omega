import { createProviderFromModel, type ModelProvider } from "@omega/core";
// These come from the package root.
import { createCypherTemplateRetriever, createKnowledgeGraphRetriever, createTextToCypherRetriever, type GraphQueryClient } from "@omega/core";

/** The schema shown to the model that writes Cypher. */
export const COMPANY_SCHEMA = "Node labels: Person {name: STRING, role: STRING}";

/** A stand-in graph client that answers every read with two people and records the statements it receives. */
export function recordingGraph(): GraphQueryClient & { readonly calls: { statement: string; parameters: unknown }[] } {
  const calls: { statement: string; parameters: unknown }[] = [];
  return {
    calls,
    async run(statement, parameters) {
      calls.push({ statement, parameters });
      return { fields: ["name", "role"], values: [["Ada", "engineer"], ["Grace", "admiral"]] };
    },
  };
}

/** The retriever whose model writes the statement, and the one whose statement is fixed. */
export function createCypherRetrievers(client: GraphQueryClient, writer: ModelProvider, extractor: ModelProvider) {
  const generated = createTextToCypherRetriever({ client, model: writer, schema: COMPANY_SCHEMA, allowedOutputFields: ["name", "role"] });
  const templated = createCypherTemplateRetriever({
    client,
    model: extractor,
    cypherQuery: "MATCH (p:Person) WHERE p.name = $name RETURN p.name AS name, p.role AS role",
    parameters: { name: { type: "string", description: "The person's name" } },
  });
  return { generated, templated };
}

/** Run both beside each other through one composed retriever and print the merged docs. */
export async function main(writer: ModelProvider, extractor: ModelProvider, query = "What does Ada do?") {
  const { generated, templated } = createCypherRetrievers(recordingGraph(), writer, extractor);
  const docs = await createKnowledgeGraphRetriever({ retrievers: [generated, templated] }).retrieve(query);
  for (const doc of docs) console.log(doc.pageContent);
  return docs;
}

/** Uses OPENAI_API_KEY; the test replays scripted replies instead. */
if (process.argv[1] === import.meta.filename) {
  const model = createProviderFromModel("openai:gpt-4o-mini");
  await main(model, model);
}
