// Tools from a real, published OpenAPI document: the Swagger Petstore (v3). The document is loaded
// from the running server, four of its nineteen operations become tools, and each tool is called
// the way an agent's tool call would call it.
import { apiTools, type JsonObject, type ToolExecutionContext } from "@omega/core";

const KEEP = new Set(["addPet", "getPetById", "findPetsByStatus", "deletePet"]);

export async function main(server: string, fetchImpl: typeof fetch = fetch) {
  const document = (await (await fetchImpl(`${server}/api/v3/openapi.json`)).json()) as JsonObject; // (1)
  const tools = apiTools(document, {
    baseUrl: `${server}/api/v3`, // (2)
    includeOperation: (operation) => KEEP.has(operation.operationId), // (3)
    credentials: { api_key: { env: "PETSTORE_API_KEY" }, petstore_auth: { env: "PETSTORE_TOKEN" } }, // (4)
    env: { PETSTORE_API_KEY: "special-key", PETSTORE_TOKEN: "token-from-your-oauth-flow" },
    fetch: fetchImpl
  });
  const lines = [`tools: ${tools.map((t) => `${t.name} (${t.annotations?.risk}, ${t.annotations?.approval?.mode ?? "no approval"})`).join(", ")}`];

  const call = async (name: string, input: JsonObject) => {
    const tool = tools.find((t) => t.name === name)!;
    return (await tool.execute(input, {} as ToolExecutionContext)) as { status: number; body: unknown }; // (5)
  };
  const pet = { id: 4242, name: "Biscuit", photoUrls: [], status: "available" };
  const added = await call("addPet", { body: pet });
  lines.push(`addPet -> ${added.status} ${JSON.stringify(added.body)}`);
  const found = await call("getPetById", { path: { petId: 4242 } });
  lines.push(`getPetById -> ${found.status} ${JSON.stringify(found.body)}`);
  const listed = await call("findPetsByStatus", { query: { status: "available" } });
  const ids = (listed.body as { id: number }[]).map((p) => p.id);
  lines.push(`findPetsByStatus -> ${listed.status}, ${ids.length} pets, 4242 listed: ${ids.includes(4242)}`);
  const deleted = await call("deletePet", { path: { petId: 4242 } });
  lines.push(`deletePet -> ${deleted.status}`);

  for (const line of lines) console.log(line);
  return { tools, lines };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "http://127.0.0.1:61081");
