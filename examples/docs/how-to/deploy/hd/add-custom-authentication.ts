import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mintServeToken, startAgentServer, type AgentServerHandle } from "@omega/agent-server";

export async function main() {
  await mkdir(".omega", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".omega", "docs-custom-auth-"));
  let server: AgentServerHandle | undefined;
  const decisions: Array<{ operationId: string; principal: unknown }> = [];
  try {
    await writeFile(join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
    // Ephemeral local credentials, not API keys. Use your application's verifier in a deployment.
    const token = mintServeToken();
    const userToken = mintServeToken();
    server = await startAgentServer({
      projectPath: root, storePath: join(root, "runs.sqlite"),
      host: "127.0.0.1", port: 0, token, env: {},
      authenticate: ({ headers }) => headers.authorization === `Bearer ${userToken}`
        ? { kind: "user", id: "reader", attributes: { role: "run-reader" } }
        : null,
      auth: {
        "*": ({ operationId, principal }) => {
          decisions.push({ operationId, principal });
          if (operationId === "listRuns" && principal.kind === "user" &&
              principal.attributes?.role === "run-reader") return { allow: true };
          return { allow: false, status: 403, reason: "Not permitted." };
        }
      }
    });
    const url = server.url;
    const get = async (pathname: string, credential?: string) => {
      const headers = credential === undefined ? {} : { authorization: `Bearer ${credential}` };
      const response = await fetch(url + pathname, { headers });
      return { status: response.status, body: await response.json() };
    };
    return {
      missing: await get("/studio/v1/runs"),
      invalid: await get("/studio/v1/runs", "not-a-valid-local-token"),
      deploymentToken: await get("/studio/v1/runs", token), // The hook has no token fallback.
      allowed: await get("/studio/v1/runs", userToken), // Empty real run list; no model call.
      denied: await get("/studio/v1/info", userToken),
      decisions
    };
  } finally {
    try { await server?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

if (process.argv[1] === import.meta.filename) await main();
