// Keep prompts in a deployment's library: push versions, point a tag at one, read and fill it.
import { connect, PromptCompileError, type RemoteAgentClient, type RemotePrompt } from "@omega/sdk";

// Step 1: push two versions of one prompt. Pushing the newest template again returns that version.
export async function pushVersions(client: RemoteAgentClient, id: string) {
  const first = await client.prompts.push(id, "Hello {{name}}, welcome to {{place}}.");
  const repeated = await client.prompts.push(id, "Hello {{name}}, welcome to {{place}}.");
  const second = await client.prompts.push(id, "Hi {{name}}! Welcome to {{place}}.", {
    variables: [
      { name: "name", type: "string", required: true },
      { name: "place", type: "string", required: false, defaultValue: "Omega" }
    ]
  });
  return { first, repeated, second };
}

// Step 2: set two tags, list their pointers and read versions.
export async function readVersions(
  client: RemoteAgentClient, id: string, first: RemotePrompt, second: RemotePrompt
) {
  const untagged = await client.prompts.tags(id);
  const tagged = await client.prompts.tag(id, "prod", first.id);
  await client.prompts.tag(id, "beta", second.id);
  const pointers = await client.prompts.tags(id);
  const prod = await client.prompts.get(id, { tag: "prod" });
  const one = await client.prompts.get(id, { version: 1 });
  const latest = await client.prompts.get(id);
  return { untagged, tagged, pointers, prod, one, latest };
}

// Step 3: fill a prompt's variables. A default fills a variable you leave out.
export function compileExamples(prod: RemotePrompt, latest: RemotePrompt) {
  return {
    prod: prod.compile({ name: "Ada", place: "the lab" }),
    latest: latest.compile({ name: "Ada" })
  };
}

// Step 4: a variable with no value and no default is named in the error.
export function missingVariable(prod: RemotePrompt) {
  try {
    prod.compile({ name: "Ada" });
  } catch (error) {
    if (!(error instanceof PromptCompileError)) throw error;
    return { message: error.message, missing: error.missing };
  }
  throw new Error("compile should have refused a missing variable");
}

// Step 5: list the library and a prompt's versions, newest first.
export async function listLibrary(client: RemoteAgentClient, id: string) {
  const prompts = await client.prompts.list();
  const versions = await client.prompts.versions(id);
  return { prompts, versions };
}

// Step 6: connect with the deployment's URL and bearer token, not its digest, and run the steps.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? "",
  id = process.env.OMEGA_PROMPT_ID ?? "docs-greeting"
) {
  const client = connect(url, { token });
  const pushed = await pushVersions(client, id);
  const read = await readVersions(client, id, pushed.first, pushed.second);
  const filled = compileExamples(read.prod, read.latest);
  const missing = missingVariable(read.prod);
  const library = await listLibrary(client, id);
  const result = { pushed, read, filled, missing, library };
  console.log(JSON.stringify(result));
  return result;
}
