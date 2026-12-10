// "Build the provider in code" on integrations/models/azure-openai: a Microsoft Entra ID token in
// place of a key, and native structured output, which Azure enforces while the model writes and
// runJson checks again after the call.
import { agent, createAzureOpenAIProvider, createOmega, jsonObjectSchema, structuredOutput } from "@omega/core";

const ticket = jsonObjectSchema({
  category: { type: "string", enum: ["billing", "bug", "other"] },
  summary: { type: "string" }
});

export async function main(getEntraToken: () => Promise<string>) {
  const azure = createAzureOpenAIProvider({
    endpoint: "https://my-resource.openai.azure.com", // (1)
    deployment: "my-gpt-4o", // (2)
    token: getEntraToken, // (3)
    responseFormat: { type: "json_schema", json_schema: { name: "ticket", strict: true, schema: ticket } } // (4)
  });
  const app = createOmega({
    providers: [azure],
    agents: [
      agent({
        name: "Ticket triage",
        instructions: "Classify the support ticket.",
        model: azure.id, // (5)
        output: structuredOutput(ticket)
      })
    ]
  });
  const result = await app.runJson("I was charged twice for order A-1042. Please refund one.");
  console.log(JSON.stringify(result.value));
  return result;
}

/** Runs a command and resolves with its standard output. */
type RunCommand = (file: string, args: readonly string[]) => Promise<string>;

async function runCommand(file: string, args: readonly string[]): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { stdout } = await promisify(execFile)(file, [...args], { encoding: "utf8" });
  return stdout;
}

/**
 * A `token` function backed by the Azure CLI (`az login` first). It asks `az` once, without blocking
 * the event loop, and reuses the token until five minutes before it expires. A failed call is not
 * cached, so the next request asks again.
 */
export function azureCliToken(run: RunCommand = runCommand, now: () => number = Date.now): () => Promise<string> {
  let cached: { readonly token: string; readonly refreshAt: number } | undefined;
  let pending: Promise<string> | undefined;
  const fetchToken = async (): Promise<string> => {
    const stdout = await run("az", ["account", "get-access-token", "--resource", "https://cognitiveservices.azure.com", "-o", "json"]);
    const reply = JSON.parse(stdout) as { accessToken: string; expires_on?: number | string; expiresOn?: string };
    // `expires_on` (epoch seconds) is in newer CLIs; older ones give only `expiresOn`, a date string.
    const expiresAt = reply.expires_on !== undefined ? Number(reply.expires_on) * 1000 : Date.parse(reply.expiresOn ?? "");
    const refreshAt = (Number.isFinite(expiresAt) ? expiresAt : now() + 10 * 60_000) - 5 * 60_000;
    cached = { token: reply.accessToken, refreshAt };
    return reply.accessToken;
  };
  return async () => {
    if (cached !== undefined && now() < cached.refreshAt) return cached.token;
    pending ??= fetchToken().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

if (process.argv[1] === import.meta.filename) {
  // Not run by CI: signs in through the Azure CLI and sends your text to your deployment.
  await main(azureCliToken());
}
