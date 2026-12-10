// Keep evaluators in a deployed registry. This saves definitions; it does not run any judges.
// Use a scratch deployment: this demo creates and deletes docs-answer-check and docs-z-summary.
import {
  connect, RemoteAgentError, type RemoteAgentClient,
  type RemoteEvaluatorList, type RemoteEvaluatorVersion
} from "@omega/sdk";

// Step 1: create two definitions. Names identify evaluators; versions identify their payloads.
export async function createDefinitions(client: RemoteAgentClient) {
  // Create in reverse name order so the list's name ordering is visible later.
  const second = await client.evaluators.create({
    name: "docs-z-summary",
    judge: { kind: "output.contains", params: { text: "summary" } }
  });
  const first = await client.evaluators.create({
    name: "docs-answer-check",
    judge: { kind: "output.contains", params: { text: "order" } },
    description: "Checks the answer mentions the order."
  });
  return { first, second };
}

// Step 2: create under the SAME name with a changed judge, then repeat the new payload.
export async function reviseDefinition(client: RemoteAgentClient, first: RemoteEvaluatorVersion) {
  const body = {
    name: first.name,
    judge: { kind: "output.contains", params: { text: "shipping" } },
    ...(first.description === undefined ? {} : { description: first.description })
  };
  const changed = await client.evaluators.create(body);
  const unchanged = await client.evaluators.create(body); // Same version, not another increment.
  // Object key order is irrelevant; omitted defaults are not filled in by the registry.
  const reordered = await client.evaluators.create({
    ...body,
    judge: { params: { text: "shipping" }, kind: "output.contains" }
  });
  return { changed, unchanged, reordered };
}

// Step 3: read the latest version and the immutable version saved before the change.
export async function readVersions(client: RemoteAgentClient, first: RemoteEvaluatorVersion) {
  const latest = await client.evaluators.get(first.name);
  const older = await client.evaluators.getVersion(first.name, first.version);
  return { latest, older };
}

// Step 4: page over names, not versions. Each item is that name's latest version.
export async function listPages(client: RemoteAgentClient) {
  const pages: RemoteEvaluatorList[] = [];
  for (let offset = 0; ; ) {
    const page = await client.evaluators.list({ limit: 1, offset });
    pages.push(page);
    offset += page.evaluators.length;
    if (page.evaluators.length === 0 || offset >= page.total) break;
  }
  return pages;
}

// Step 5: delete every version of both demo names, then verify latest AND pinned reads fail.
export async function deleteDefinitions(
  client: RemoteAgentClient, definitions: readonly RemoteEvaluatorVersion[]
) {
  const deleted = [];
  const missing = [];
  async function notFound(request: Promise<unknown>) {
    try { await request; } catch (error) {
      if (error instanceof RemoteAgentError && error.status === 404 &&
          error.code === "evaluator_not_found") {
        return { status: error.status, code: error.code };
      }
      throw error;
    }
    throw new Error("Deleted evaluator was still readable");
  }
  for (const definition of definitions) {
    const name = definition.name;
    deleted.push(await client.evaluators.delete(name));
    missing.push({
      name,
      latest: await notFound(client.evaluators.get(name)),
      older: await notFound(client.evaluators.getVersion(name, definition.version))
    });
  }
  const remaining = await client.evaluators.list();
  return { deleted, missing, remaining };
}

// Step 6: connect with the deployment's URL and bearer token, not its digest, and run the steps.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const created = await createDefinitions(client);
  const revised = await reviseDefinition(client, created.first);
  const read = await readVersions(client, created.first);
  const pages = await listPages(client);
  const removed = await deleteDefinitions(client, [created.first, created.second]);
  const result = { created, revised, read, pages, removed };
  console.log(JSON.stringify(result));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
