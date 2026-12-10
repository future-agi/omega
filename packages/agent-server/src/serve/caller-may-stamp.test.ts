// info.caller.may under omega serve with project authentication is decided by the same path as the routes it names: a create that
// stamps a new thread or preset passes only with a stamp the server can store that satisfies its own filter, and an allow whose filter
// is malformed refuses. The page is not told it may do what the real request is refused. The real agent server (front, Studio, worker) on the serve fixture; deterministic, no provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import type { ServeAuthDecision } from "./auth/actions.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const TOKEN = mintServeToken();
let dir: string;
let server: AgentServerHandle;

// Nine entries: more than a stamp or a filter may hold, so the route refuses the allow that carries it.
const MALFORMED: Readonly<Record<string, string>> = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`k${index}`, "v"]));

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-caller-may-stamp-"));
  server = await startAgentServer({
    projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "auth.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
    authenticate: ({ headers }) => {
      const given = headers["x-omega-project-authorization"];
      return given === "Bearer ada" ? { kind: "user", id: "ada" } : given === "Bearer sam" ? { kind: "user", id: "sam" } : null;
    },
    auth: {
      // Ada's create is stamped for her own scope; Sam's carries a stamp the server cannot store, which the route refuses.
      "threads:create": (request): ServeAuthDecision => request.principal.kind === "user" && request.principal.id === "ada"
        ? { allow: true, filter: { owner: "ada" }, metadata: { owner: "ada" } } : { allow: true, metadata: MALFORMED },
      "assistants:create": (request): ServeAuthDecision => request.principal.kind === "user" && request.principal.id === "ada"
        ? { allow: true, filter: { owner: "ada" }, metadata: { owner: "ada" } } : { allow: true, metadata: MALFORMED },
      // Sam's run allow carries a filter the route cannot hold as a scope.
      "threads:create_run": (request): ServeAuthDecision => request.principal.kind === "user" && request.principal.id === "ada" ? { allow: true } : { allow: true, filter: MALFORMED },
      "*": () => ({ allow: true })
    }
  });
}, 120_000);
afterAll(async () => { await server?.close(); await rm(dir, { recursive: true, force: true }); });

async function may(user: string): Promise<string[]> {
  const response = await fetch(`${server.url}/studio/v1/info`, { headers: { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": `Bearer ${user}` } });
  expect(response.status).toBe(200);
  return (await response.json() as { caller: { may: string[] } }).caller.may;
}

async function createThread(user: string): Promise<number> {
  const response = await fetch(`${server.url}/studio/v1/threads`, {
    method: "POST", body: "{}",
    headers: { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": `Bearer ${user}`, "content-type": "application/json" }
  });
  await response.body?.cancel();
  return response.status;
}

describe("the caller's abilities follow the routes' own stamp and filter checks", () => {
  it("a create whose stamp the server cannot store is refused, and info does not say the caller may create", async () => {
    expect(await createThread("sam")).toBe(403);
    const sam = await may("sam");
    expect(sam).not.toContain("threads:create");
    expect(sam).not.toContain("assistants:create");
  });
  it("a run allow whose filter the route cannot hold is not reported as an ability", async () => {
    expect(await may("sam")).not.toContain("run");
  });
  it("a stamped, scoped create is allowed by the route and reported", async () => {
    expect(await createThread("ada")).toBeLessThan(300);
    expect(await may("ada")).toEqual(expect.arrayContaining(["run", "threads:create", "assistants:create"]));
  });
});
