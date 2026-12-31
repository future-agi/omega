// The opt-in role checks and the swarm approval inbox, through a real Studio server. Under serve the test writes the
// private headers that the authenticated front sets.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withStudioToken } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { SwarmApprovalInbox } from "../approvals/swarm-inbox.js";
import type { StudioProject } from "../project/types.js";
import { encodeServeAuthUser, SERVE_AUTH_USER_HEADER } from "../receipts/auth-user.js";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { authorizeSwarmRouteRequest } from "./swarm-rbac.js";
import type { StudioSwarmAccess } from "./swarm-access.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const SERVE = { identity: { mode: "serve", deployment: null, authHandlers: false } } as const;
const project: StudioProject = {
  name: "swarm-access",
  root: process.cwd(),
  source: "manifest",
  secretValues: [],
  entries: [],
};
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(options: Partial<StudioServerOptions> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-swarm-access-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ token: TOKEN, project, devStore, ...options });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return async (method: string, route: string, actor?: string, body?: unknown, token = TOKEN) => {
    const user = actor?.startsWith("user:")
      ? encodeServeAuthUser({ identity: actor.slice(5), permissions: [] })
      : undefined;
    const response = await fetch(
      server.url + route,
      withStudioToken(token, {
        method,
        headers: {
          "content-type": "application/json",
          ...(actor === undefined ? {} : { "x-omega-actor": actor }),
          ...(user !== undefined && "value" in user
            ? { [SERVE_AUTH_USER_HEADER]: user.value }
            : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const text = await response.text();
    return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
  };
}

const ROLES: Record<string, readonly string[]> = {
  ada: ["swarm:operator", "swarm:approver"],
  olly: ["swarm:observer"],
  eve: ["swarm:operator"],
};
const access: StudioSwarmAccess = {
  owner: { tenantId: "acme" },
  principalOf: ({ actor, user }) => {
    if (user === undefined)
      return actor === "token"
        ? { id: "token", kind: "token", tenantId: "acme", roles: ["swarm:operator"] }
        : undefined;
    return {
      id: user.identity,
      kind: "user",
      tenantId: user.identity === "eve" ? "other" : "acme",
      roles: ROLES[user.identity] ?? [],
    };
  },
};
const THREADS = "/studio/v1/threads";

describe("role checks", () => {
  it("are off unless the server is given them, under omega dev and under serve", async () => {
    expect((await (await start())("POST", THREADS, undefined, {})).status).toBeLessThan(300);
    expect((await (await start(SERVE))("POST", THREADS, "token", {})).status).toBeLessThan(300);
  });

  it("let an observer read and not write, and refuse another tenant and a caller nobody names", async () => {
    const call = await start({ ...SERVE, swarmAccess: access });
    expect((await call("POST", THREADS, "user:ada", {})).status).toBeLessThan(300);
    expect((await call("GET", THREADS, "user:olly")).status).toBe(200);
    expect(await call("POST", THREADS, "user:olly", {})).toMatchObject({
      status: 403,
      body: { error: { code: "missing_grant" } },
    });
    expect((await call("GET", THREADS, "user:eve")).body.error.code).toBe("tenant_mismatch");
    expect(await call("GET", THREADS, "service")).toMatchObject({
      status: 401,
      body: { error: { code: "unauthenticated" } },
    });
    expect(
      (await call("GET", THREADS, "user:ada", undefined, "wrong_token_000000000000000000000000"))
        .body.error.code,
    ).toBe("unauthorized");
  });

  it("ask for a cancel where a read cancels, and for a delete where a cancel deletes", () => {
    const ask = (
      method: string,
      pathname: string,
      search: string,
      roles: readonly string[],
      scopes?: readonly string[],
    ) =>
      authorizeSwarmRouteRequest({
        method,
        pathname,
        search,
        owner: { tenantId: "acme" },
        principal: {
          id: "a",
          kind: "user",
          tenantId: "acme",
          roles,
          ...(scopes === undefined ? {} : { scopes }),
        },
      }).code;
    const stream = "/studio/v1/threads/t1/stream";
    expect(ask("GET", stream, "", ["swarm:observer"])).toBe("read");
    expect(ask("GET", stream, "?cancelOnDisconnect=true", ["swarm:observer"])).toBe(
      "missing_grant",
    );
    expect(ask("GET", stream, "?cancelOnDisconnect=true", ["swarm:operator"])).toBe("granted");
    const cancel = "/studio/v1/runs/r1/cancel";
    expect(ask("POST", cancel, "", ["swarm:operator"], ["swarm.run:cancel"])).toBe("granted");
    expect(ask("POST", cancel, "?action=rollback", ["swarm:operator"], ["swarm.run:cancel"])).toBe(
      "missing_scope",
    );
  });

  it("come before every other route code: a stop by the shared token is refused, and one by an approver without the role", async () => {
    const call = await start({ ...SERVE, swarmAccess: access });
    expect((await call("POST", "/studio/v1/deployment/stop", "token", {})).body.error.code).toBe(
      "human_required",
    );
    expect((await call("POST", "/studio/v1/deployment/stop", "user:ada", {})).body.error.code).toBe(
      "missing_grant",
    );
    expect((await call("POST", "/studio/v1/no-such-route", "user:ada", {})).body.error.code).toBe(
      "route_not_listed",
    );
  });
});

describe("the swarm approval inbox", () => {
  const ask = (inbox: SwarmApprovalInbox, id: string, extra: object = {}) =>
    inbox.request({
      id,
      swarmId: "s1",
      workerId: "w1",
      role: "coder",
      tool: "shell",
      arguments: { cmd: "ls" },
      ...extra,
    });
  const idOf = (id: string) => encodeURIComponent(`swarm-approval:${id}`);

  it("is not there unless the server is given one", async () => {
    const call = await start();
    expect((await call("GET", "/studio/v1/approvals")).body.approvals).toEqual([]);
    expect((await call("GET", `/studio/v1/approvals/${idOf("a")}`)).status).toBe(404);
  });

  it("lists, reads and decides a worker's approval once, by the person at the machine", async () => {
    const inbox = new SwarmApprovalInbox();
    ask(inbox, "a");
    const call = await start({ swarmInbox: inbox });
    const list = await call("GET", "/studio/v1/approvals?kind=tool");
    expect(list.body).toMatchObject({
      pending: 1,
      approvals: [
        {
          id: "swarm-approval:a",
          runId: "s1",
          status: "pending",
          subject: { tool: "shell", arguments: { cmd: "ls" } },
        },
      ],
    });
    const route = `/studio/v1/approvals/${idOf("a")}/decide`;
    expect((await call("POST", route, undefined, { decision: "deny" })).status).toBe(422);
    expect((await call("POST", route, undefined, { decision: "approve" })).body).toMatchObject({
      approval: {
        status: "resolved",
        resolution: { decision: "approve", actor: { kind: "user" } },
      },
    });
    expect((await call("POST", route, undefined, { decision: "approve" })).body.duplicate).toBe(
      true,
    );
    expect(await call("POST", route, undefined, { decision: "deny", reason: "no" })).toMatchObject({
      status: 409,
      body: { error: { details: { refusal: { code: "APPROVAL_ALREADY_DECIDED" } } } },
    });
    const receipts = (await call("GET", "/studio/v1/receipts")).body.receipts.filter(
      (receipt: any) => receipt.operationId === "decideApproval",
    );
    expect(receipts).toMatchObject([
      {
        detail: {
          approvalId: "swarm-approval:a",
          swarmId: "s1",
          tool: "shell",
          decision: "approve",
        },
      },
    ]);
    ask(inbox, "bound");
    expect(
      (
        await call("POST", `/studio/v1/approvals/${idOf("bound")}/decide`, undefined, {
          decision: "approve",
          subjectSha256: "0".repeat(64),
        })
      ).status,
    ).toBe(409);
    expect(inbox.get("a")?.resolution?.actor).toMatchObject({ id: "local", kind: "human" });
  });

  it("lets no token, service or dispatch caller decide under serve, and shows an expired one as expired", async () => {
    let at = Date.now();
    const inbox = new SwarmApprovalInbox({ clock: () => at });
    ask(inbox, "a", { ttlMs: 60_000 });
    ask(inbox, "b");
    const call = await start({ ...SERVE, swarmInbox: inbox });
    for (const actor of ["token", "service", undefined]) {
      expect(
        (
          await call("POST", `/studio/v1/approvals/${idOf("b")}/decide`, actor, {
            decision: "approve",
          })
        ).status,
        String(actor),
      ).toBe(403);
    }
    expect(
      (
        await call("POST", `/studio/v1/approvals/${idOf("b")}/decide`, "user:ada", {
          decision: "approve",
        })
      ).status,
    ).toBe(200);
    at += 60_000;
    expect((await call("GET", `/studio/v1/approvals/${idOf("a")}`)).body.status).toBe("expired");
    expect(
      (
        await call("POST", `/studio/v1/approvals/${idOf("a")}/decide`, "user:ada", {
          decision: "approve",
        })
      ).status,
    ).toBe(409);
  });

  it("asks for the approver's role as well when the server has role checks", async () => {
    const inbox = new SwarmApprovalInbox();
    ask(inbox, "a");
    const call = await start({ ...SERVE, swarmInbox: inbox, swarmAccess: access });
    const route = `/studio/v1/approvals/${idOf("a")}/decide`;
    expect((await call("POST", route, "user:olly", { decision: "approve" })).body.error.code).toBe(
      "missing_grant",
    );
    expect((await call("POST", route, "user:ada", { decision: "approve" })).status).toBe(200);
  });
});
