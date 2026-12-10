// Under omega serve with project authentication, GET /studio/v1/info tells the page what THIS caller may do: the abilities the front's
// own authorization decision allows (info.caller.may). The real agent server (front, Studio, worker) on the serve fixture; deterministic, no provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const TOKEN = mintServeToken();
let dir: string;
let server: AgentServerHandle;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-caller-may-"));
  server = await startAgentServer({
    projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "auth.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
    authenticate: ({ headers }) => {
      const given = headers["x-omega-project-authorization"];
      return given === "Bearer ada" ? { kind: "user", id: "ada" } : given === "Bearer vera" ? { kind: "user", id: "vera" } : null;
    },
    auth: {
      "threads:create_run": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot start runs." } : { allow: true },
      "assistants:delete": () => ({ allow: false, status: 403, reason: "No deleting." }),
      "threads:create": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot create threads." } : { allow: true },
      "threads:delete": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot delete threads." } : { allow: true },
      "runs:delete": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot delete runs." } : { allow: true },
      "threads:update": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot rename threads." } : { allow: true },
      "runs:update": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot change runs." } : { allow: true },
      "runs:create": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot start runs." } : { allow: true },
      "projects:write": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
      "annotationQueues:write": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
      "evaluators:create": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
      "evaluators:delete": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
      "datasets:update": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
      "datasets:delete": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
      "experiments:create": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
      "runs:share": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers cannot share runs." } : { allow: true },
      "store:update": (request) => request.principal.kind === "user" && request.principal.id === "vera" ? { allow: false, status: 403, reason: "Viewers can only read." } : { allow: true },
    "prices:write": () => ({ allow: true }),
      "*": () => ({ allow: true })
    }
  });
}, 120_000);
afterAll(async () => { await server?.close(); await rm(dir, { recursive: true, force: true }); });

async function caller(headers: Record<string, string>): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${server.url}/studio/v1/info`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
  expect(response.status).toBe(200);
  return (await response.json() as { caller: Record<string, unknown> | null }).caller;
}

describe("the caller's abilities in the info answer, behind the front", () => {
  it("an app user may run and edit but not do what a handler or the operator-only rule refuses", async () => {
    expect(await caller({ "x-omega-project-authorization": "Bearer ada" })).toEqual({
      name: "ada", kind: "user", unnamed: true, may: ["run", "assistants:create", "assistants:edit", "prices:write", "threads:create", "threads:delete", "runs:delete", "threads:update", "runs:create", "crons:create",
        "crons:update", "crons:delete", "projects:create", "projects:update", "projects:delete", "queues:create", "queues:delete", "queues:add", "queues:review",
        "evaluators:create", "evaluators:delete", "datasets:update", "datasets:delete", "experiments:create",
        "shares:create", "feedback:create", "store:write", "memory:write"]
    });
  });
  it("a user the handler refuses a run is not told they may run", async () => {
    const vera = await caller({ "x-omega-project-authorization": "Bearer vera" });
    expect((vera as { may: string[] }).may).not.toContain("run");
    expect((vera as { may: string[] }).may).toContain("assistants:create");
  });
  it("starting and deleting conversations, deleting runs and reading code are decided too; code is the operator's alone", async () => {
    const ada = (await caller({ "x-omega-project-authorization": "Bearer ada" })) as { may: string[] };
    expect(ada.may).toEqual(expect.arrayContaining(["threads:create", "threads:delete", "runs:delete"]));
    expect(ada.may).not.toContain("source:read");
    const vera = (await caller({ "x-omega-project-authorization": "Bearer vera" })) as { may: string[] };
    expect(vera.may).not.toContain("threads:create");
    expect(vera.may).not.toContain("threads:delete");
    expect(vera.may).not.toContain("runs:delete");
    expect(vera.may).not.toContain("source:read");
    // The deployment's operator (the serve token, no project authentication) may read code.
    const own = await startAgentServer({ projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "operator.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" } });
    try {
      const response = await fetch(`${own.url}/studio/v1/info`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(response.status).toBe(200);
      const operator = (await response.json() as { caller: { may: string[] } }).caller;
      expect(operator.may).toEqual(expect.arrayContaining(["threads:create", "threads:delete", "runs:delete", "source:read", "calls:try", "store:write"]));
    } finally { await own.close(); }
  }, 120_000);
  it("renaming a conversation, running several inputs and making a schedule are decided as their own routes are", async () => {
    const ada = (await caller({ "x-omega-project-authorization": "Bearer ada" })) as { may: string[] };
    expect(ada.may).toEqual(expect.arrayContaining(["threads:update", "runs:create", "crons:create", "assistants:create"]));
    const vera = (await caller({ "x-omega-project-authorization": "Bearer vera" })) as { may: string[] };
    expect(vera.may).not.toContain("threads:update");
    expect(vera.may).not.toContain("runs:create");
    expect(vera.may).not.toContain("crons:create");
  });
  it("making, renaming and deleting tracing projects and making, filling, deleting and reviewing review queues are decided as their routes are", async () => {
    const ada = (await caller({ "x-omega-project-authorization": "Bearer ada" })) as { may: string[] };
    const vera = (await caller({ "x-omega-project-authorization": "Bearer vera" })) as { may: string[] };
    for (const ability of ["projects:create", "projects:update", "projects:delete", "queues:create", "queues:delete", "queues:add", "queues:review"]) {
      expect(ada.may, ability).toContain(ability);
      expect(vera.may, ability).not.toContain(ability);
    }
  });
  it("making and deleting evaluators, changing and deleting datasets and running experiments are decided as their routes are", async () => {
    const ada = (await caller({ "x-omega-project-authorization": "Bearer ada" })) as { may: string[] };
    const vera = (await caller({ "x-omega-project-authorization": "Bearer vera" })) as { may: string[] };
    for (const ability of ["evaluators:create", "evaluators:delete", "datasets:update", "datasets:delete", "experiments:create"]) {
      expect(ada.may, ability).toContain(ability);
      expect(vera.may, ability).not.toContain(ability);
    }
    // The real routes agree with the list: the viewer's evaluator save is refused with the handler's reason.
    const response = await fetch(`${server.url}/studio/v1/evaluators`, {
      method: "POST", body: JSON.stringify({ name: "answer-check", judge: { kind: "workflow.status", params: { status: "succeeded" } } }),
      headers: { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer vera", "content-type": "application/json" }
    });
    expect(response.status).toBe(403);
    await response.body?.cancel();
  });
  it("sharing, rating, writing the keyed store and memories are decided as their routes are; trying a call is the operator's", async () => {
    const ada = (await caller({ "x-omega-project-authorization": "Bearer ada" })) as { may: string[] };
    const vera = (await caller({ "x-omega-project-authorization": "Bearer vera" })) as { may: string[] };
    for (const ability of ["shares:create", "feedback:create", "store:write", "memory:write"]) {
      expect(ada.may, ability).toContain(ability);
      expect(vera.may, ability).not.toContain(ability);
    }
    expect(ada.may).not.toContain("calls:try");
    expect(vera.may).not.toContain("calls:try");
  });
  it("pausing, editing or running a schedule now and deleting one are decided as their routes are, and the routes agree", async () => {
    const ada = (await caller({ "x-omega-project-authorization": "Bearer ada" })) as { may: string[] };
    const vera = (await caller({ "x-omega-project-authorization": "Bearer vera" })) as { may: string[] };
    for (const ability of ["crons:update", "crons:delete"]) {
      expect(ada.may, ability).toContain(ability);
      expect(vera.may, ability).not.toContain(ability);
    }
    // Each row's routes: the viewer is refused before the schedule is looked up; Ada passes the decision and hears the schedule is unknown.
    // Run now (POST {id}/run) is asked as the same runs:update its update is, so the one crons:update ability covers it.
    const routes: Array<readonly [string, string, string | undefined]> = [
      ["PATCH", "/studio/v1/crons/no-such-cron", JSON.stringify({ paused: true })],
      ["POST", "/studio/v1/crons/no-such-cron/run", "{}"],
      ["DELETE", "/studio/v1/crons/no-such-cron", undefined]
    ];
    for (const [method, pathname, body] of routes) {
      for (const [who, status] of [["vera", 403], ["ada", 404]] as const) {
        const response = await fetch(`${server.url}${pathname}`, {
          method, ...(body === undefined ? {} : { body }),
          headers: { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": `Bearer ${who}`, "content-type": "application/json", "idempotency-key": `key-${who}-${method}` }
        });
        expect(response.status, `${who} ${method} ${pathname}`).toBe(status);
        await response.body?.cancel();
      }
    }
  });
  it("a dataset's row Remove is the same update decision its add is: a handler that refuses deletes still lets the list and Remove agree", async () => {
    const own = await startAgentServer({
      projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "datasets.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
      authenticate: ({ headers }) => headers["x-omega-project-authorization"] === "Bearer ada" ? { kind: "user", id: "ada" } : null,
      auth: {
        datasets: (request) => request.action === "delete" ? { allow: false, status: 403, reason: "Editors cannot delete." } : { allow: true },
        "*": () => ({ allow: true })
      }
    });
    try {
      const headers = { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer ada" };
      const info = await fetch(`${own.url}/studio/v1/info`, { headers });
      const may = (await info.json() as { caller: { may: string[] } }).caller.may;
      expect(may).toContain("datasets:update");
      expect(may).not.toContain("datasets:delete");
      // Remove (DELETE rows/{rowId}) passes the decision and reaches Studio, which says the dataset is unknown; the dataset's own delete is refused.
      const remove = await fetch(`${own.url}/studio/v1/datasets/no-such-dataset/rows/row-1`, { method: "DELETE", headers });
      expect(remove.status).not.toBe(403);
      await remove.body?.cancel();
      const drop = await fetch(`${own.url}/studio/v1/datasets/no-such-dataset`, { method: "DELETE", headers });
      expect(drop.status).toBe(403);
      await drop.body?.cancel();
    } finally { await own.close(); }
  }, 120_000);
  it("the keyed store's write is reported only when both its Save and its Delete are allowed", async () => {
    const own = await startAgentServer({
      projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "store.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
      authenticate: ({ headers }) => headers["x-omega-project-authorization"] === "Bearer ada" ? { kind: "user", id: "ada" } : null,
      auth: {
        "store:update": () => ({ allow: true }),
        "store:delete": () => ({ allow: false, status: 403, reason: "Editors cannot delete." }),
        "*": () => ({ allow: true })
      }
    });
    try {
      const info = await fetch(`${own.url}/studio/v1/info`, { headers: { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer ada" } });
      const may = (await info.json() as { caller: { may: string[] } }).caller.may;
      expect(may).toContain("memory:write");
      expect(may).not.toContain("store:write");
    } finally { await own.close(); }
  }, 120_000);
  it("a client cannot name its own abilities: a sent x-omega-caller-may is dropped", async () => {
    const sent = await caller({ "x-omega-project-authorization": "Bearer vera", "x-omega-caller-may": JSON.stringify(["run", "deployment:deploy"]) });
    expect((sent as { may: string[] }).may).not.toContain("run");
    expect((sent as { may: string[] }).may).not.toContain("deployment:deploy");
  });
});
