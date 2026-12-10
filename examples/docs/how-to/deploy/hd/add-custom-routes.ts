import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mintServeToken, startAgentServer, type AgentServerHandle } from "@omega/agent-server";
import { importUserModule } from "@omega/studio";

export async function main() {
  await mkdir(".omega", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".omega", "docs-custom-routes-"));
  let server: AgentServerHandle | undefined;
  try {
    const authorize = { method: "GET", path: "/studio/v1/info" };
    // A real routes-only project; the generated files are removed after the server closes.
    await writeFile(join(root, "omega.studio.json"), JSON.stringify({
      entries: [],
      http: {
        routes: [{ method: "GET", path: "/custom/status", module: "./routes.mjs",
          export: "status", authorize }],
        mounts: [{ prefix: "/apps/echo/", module: "./routes.mjs",
          export: "application", authorize }],
        middleware: [{ module: "./routes.mjs", export: "observe" }, { module: "./routes.mjs", export: "requireJson" }]
      }
    }));
    // Trusted project modules run in the server process, not in a sandbox.
    await writeFile(join(root, "routes.mjs"), `
export const events = [];
export function status(request) {
  return Response.json({ status: "ok", path: new URL(request.url).pathname });
}
export function requireJson(request, next) {
  if (request.headers.get("accept") !== "application/json") {
    return Response.json({ error: "accept_json_required" }, { status: 406 });
  }
  return next();
}
export function application(request) {
  const url = new URL(request.url);
  return Response.json({ path: url.pathname, query: url.search }, { status: 201 });
}
export async function observe(request, next) {
  const path = new URL(request.url).pathname;
  events.push({ path, phase: "before" });
  const response = await next();
  events.push({ path, phase: "after", status: response.status });
  return response; // Observe built-in responses; replacing them after next() is unsupported.
}
`);
    const token = mintServeToken();
    server = await startAgentServer({
      projectPath: root, storePath: join(root, "runs.sqlite"),
      host: "127.0.0.1", port: 0, token, env: {}
    });
    const loaded = await importUserModule("./routes.mjs", root);
    const events = loaded.events as Array<{ path: string; phase: string; status?: number }>;
    const url = server.url;
    const get = async (pathname: string, authenticated = true, json = true) => {
      const headers = { ...(authenticated ? { authorization: `Bearer ${token}` } : {}), ...(json ? { accept: "application/json" } : {}) };
      const response = await fetch(url + pathname, { headers });
      return { status: response.status, body: await response.json() };
    };
    return {
      route: await get("/custom/status"),
      mount: await get("/apps/echo/items?q=hello%20world&tag=a%2Fb"),
      studio: await get("/studio/v1/runs"),
      notFound: await get("/studio/v1/runs/missing"),
      refused: await get("/custom/status", true, false),
      health: await get("/health", false),
      events
    };
  } finally {
    try { await server?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

if (process.argv[1] === import.meta.filename) await main();
