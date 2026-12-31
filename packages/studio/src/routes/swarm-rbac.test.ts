import { readFileSync } from "node:fs";
import type { OmegaAccessPolicy } from "@omega/core";
import { describe, expect, it } from "vitest";
import { STUDIO_ROUTES } from "./index.js";
import {
  authorizeSwarmRouteRequest,
  SWARM_ACCESS_POLICY,
  SWARM_RBAC_EXEMPT_ROUTES,
  SWARM_ROUTE_RULES,
  type SwarmPrincipal,
  type SwarmRouteRequest,
  type SwarmRouteRule,
} from "./swarm-rbac.js";

const OWNER = { tenantId: "tenant-a" };
const ALL_ROLES = SWARM_ACCESS_POLICY.roles.map(({ role }) => role);
const person = (roles: readonly string[], extra: Partial<SwarmPrincipal> = {}): SwarmPrincipal => ({
  id: "ada",
  kind: "user",
  tenantId: "tenant-a",
  roles,
  ...extra,
});
const EVERYTHING = person(ALL_ROLES);
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, "x1");
const key = ({ method, path }: { readonly method: string; readonly path: string }) =>
  `${method} ${path}`;

function ask(method: string, pathname: string, extra: Partial<SwarmRouteRequest> = {}) {
  return authorizeSwarmRouteRequest({
    method,
    pathname,
    principal: EVERYTHING,
    owner: OWNER,
    ...extra,
  });
}
const askRule = (rule: SwarmRouteRule, extra: Partial<SwarmRouteRequest> = {}) =>
  ask(rule.method, concrete(rule.path), extra);
const codeOf = (result: ReturnType<typeof ask>) => result.code;

const serveSource = (file: string) =>
  readFileSync(new URL(`../../../agent-server/src/serve/${file}`, import.meta.url), "utf8");

describe("route coverage", () => {
  const listed = [...SWARM_ROUTE_RULES, ...SWARM_RBAC_EXEMPT_ROUTES];
  const mutating = STUDIO_ROUTES.filter((route) => route.method !== "GET");

  it("lists each route once", () => {
    const keys = listed.map(key);
    expect(keys.filter((item, index) => keys.indexOf(item) !== index)).toEqual([]);
  });

  it("covers every mutating Studio route, under its own operation", () => {
    expect(mutating.length).toBeGreaterThan(0);
    const byKey = new Map(listed.map((item) => [key(item), item]));
    expect(mutating.filter((route) => !byKey.has(key(route))).map(key)).toEqual([]);
    const misnamed = mutating.filter((route) => {
      const item = byKey.get(key(route))!;
      return "requires" in item && item.operationId !== route.operationId;
    });
    expect(misnamed.map(key)).toEqual([]);
  });

  it("names no Studio route that does not exist", () => {
    const real = new Set(mutating.map(key));
    expect(
      listed.filter((item) => item.surface === "studio" && !real.has(key(item))).map(key),
    ).toEqual([]);
  });

  it("exempts no Studio route that changes anything", () => {
    const rows = [
      ...serveSource("auth/actions.ts").matchAll(/(\w+): \{ resource: "(\w+)", action: "(\w+)"/g),
    ];
    const actions = new Map(rows.map(([, operation, , action]) => [operation!, action!]));
    expect(actions.size).toBeGreaterThan(100);
    const exempted = new Set(SWARM_RBAC_EXEMPT_ROUTES.map(key));
    const writes = mutating.filter(
      (route) =>
        exempted.has(key(route)) &&
        !["read", "search"].includes(actions.get(route.operationId!) ?? "unclassified"),
    );
    expect(writes.map(key)).toEqual([]);
  });

  it("leaves what serve keeps for its operator to neither runner nor operator", () => {
    const source = serveSource("auth/actions.ts");
    const operatorOnly = new Set(
      [...source.matchAll(/(\w+): \{[^{}]*operatorOnly: true[^{}]*\}/g)].map((match) => match[1]!),
    );
    const rules = SWARM_ROUTE_RULES.filter(
      (rule) => rule.operationId !== undefined && operatorOnly.has(rule.operationId),
    );
    expect(rules.length).toBeGreaterThan(10);
    const open = rules.filter(
      (rule) => rule.roles.includes("swarm:runner") || rule.roles.includes("swarm:operator"),
    );
    expect(open.map(key)).toEqual([]);
  });

  it("covers every non-GET route of the LangGraph mount's table", () => {
    const source = serveSource("mounts/langgraph/translate.ts");
    const declared = [...source.matchAll(/^ {2}route\("(POST|PUT|PATCH|DELETE)", "([^"]+)"/gm)].map(
      ([, method, path]) => `${method} ${path}`,
    );
    expect(declared.length).toBeGreaterThan(30);
    const known = new Set(listed.filter((item) => item.surface === "langgraph").map(key));
    expect(declared.filter((item) => !known.has(item))).toEqual([]);
    expect([...known].filter((item) => !declared.includes(item))).toEqual([]);
  });

  it("covers every swarm control action the hub routes", () => {
    const source = serveSource("mounts/swarm.ts");
    const pattern = /const CONTROL_ROUTE =\s*\/(.+)\/u;/.exec(source)?.[1] ?? "";
    const [targeted, whole] = [...pattern.matchAll(/\(((?:[a-z]+\|)+[a-z]+)\)/g)]
      .slice(1)
      .map((match) => match[1]!.split("|"));
    const rules = new Set(
      SWARM_ROUTE_RULES.filter((rule) => rule.surface === "serve-swarm").map((rule) => rule.path),
    );
    expect(targeted!.length).toBeGreaterThan(3);
    for (const action of targeted!) {
      for (const group of ["members", "squads"])
        expect(rules).toContain(`/swarm/v1/swarms/{swarmId}/${group}/{targetId}/${action}`);
    }
    for (const action of whole!) expect(rules).toContain(`/swarm/v1/swarms/{swarmId}/${action}`);
  });

  it("covers every POST path the hub compares by name", () => {
    const source = serveSource("mounts/swarm.ts");
    const declared = [...source.matchAll(/context\.pathname === "(\/swarm\/v1\/[a-z-]+)"/g)].map(
      (match) => `POST ${match[1]}`,
    );
    expect(declared.length).toBeGreaterThan(5);
    const known = new Set(SWARM_ROUTE_RULES.map(key));
    expect(declared.filter((item) => !known.has(item))).toEqual([]);
  });

  it("gives every rule a requirement and a role that holds it", () => {
    for (const rule of SWARM_ROUTE_RULES) {
      expect(rule.requires.length, key(rule)).toBeGreaterThan(0);
      expect(rule.roles.length, key(rule)).toBeGreaterThan(0);
      expect(rule.roles, key(rule)).not.toContain("swarm:observer");
      expect(rule.scopes).toEqual(
        rule.requires.map(({ resource, action }) => `${resource}:${action}`),
      );
    }
  });

  it("asks a person for every approval decision and every stop or resume of a deployment", () => {
    const guarded = SWARM_ROUTE_RULES.filter((rule) =>
      rule.scopes.some((scope) =>
        ["swarm.approval:decide", "swarm.deployment:stop", "swarm.deployment:resume"].includes(
          scope,
        ),
      ),
    );
    expect(guarded.length).toBeGreaterThan(8);
    expect(guarded.filter((rule) => rule.human !== "always").map(key)).toEqual([]);
  });
});

describe.each(SWARM_ROUTE_RULES.map((rule) => [key(rule), rule] as const))("%s", (_name, rule) => {
  it("answers 401 with no principal", () => {
    const result = askRule(rule, { principal: undefined });
    expect(result).toMatchObject({
      allowed: false,
      status: 401,
      code: "unauthenticated",
      headers: { "www-authenticate": "Bearer" },
    });
  });

  it("answers 403 to a caller without the grant", () => {
    const result = askRule(rule, { principal: person(["swarm:observer"]) });
    expect(result).toMatchObject({ allowed: false, status: 403, code: "missing_grant" });
  });

  it("answers 403 across tenants, whatever the roles", () => {
    expect(codeOf(askRule(rule, { owner: { tenantId: "tenant-b" } }))).toBe("tenant_mismatch");
    expect(codeOf(askRule(rule, { owner: undefined }))).toBe("tenant_mismatch");
  });

  it("allows a person who holds the roles", () => {
    expect(askRule(rule)).toMatchObject({ allowed: true, code: "granted" });
  });

  it("allows each listed role alone, adding the approver when a decision rides along", () => {
    for (const role of rule.roles) {
      expect(
        codeOf(askRule(rule, { principal: person([role]), carriesDecision: false })),
        role,
      ).toBe("granted");
    }
  });

  if (rule.human !== undefined) {
    it("refuses every credential that is not a person", () => {
      for (const kind of ["token", "service", "channel", "dispatch"] as const) {
        const result = askRule(rule, { principal: person(ALL_ROLES, { kind }) });
        expect(result, kind).toMatchObject({ allowed: false, status: 403, code: "human_required" });
      }
    });
  }
});

describe("unlisted and malformed requests", () => {
  it.each([
    ["POST", "/studio/v1/runs/x1/teleport"],
    ["DELETE", "/studio/v1/approvals/x1"],
    ["POST", "/studio/v1/runs/x1/cancel/"],
    ["POST", "/swarm/v1/swarms/x1/obliterate"],
    ["PROPFIND", "/studio/v1/runs"],
    ["POST", "/a2a"],
  ])("denies %s %s even under an allow-all policy and a wildcard role", (method, pathname) => {
    const policy: OmegaAccessPolicy = {
      defaultDecision: "allow",
      roles: [{ role: "root", grants: [{ resource: "*", actions: ["*"] }] }],
    };
    const result = authorizeSwarmRouteRequest(
      { method, pathname, principal: person(["root"]), owner: OWNER },
      { policy },
    );
    expect(result).toMatchObject({ allowed: false, status: 403, code: "route_not_listed" });
  });

  it("ignores a policy's allow default on a listed route", () => {
    const policy: OmegaAccessPolicy = { defaultDecision: "allow", roles: [] };
    const result = authorizeSwarmRouteRequest(
      { method: "POST", pathname: "/studio/v1/runs", principal: person([]), owner: OWNER },
      { policy },
    );
    expect(codeOf(result)).toBe("missing_grant");
  });

  it("denies when the policy has no roles of its own", () => {
    const result = authorizeSwarmRouteRequest(
      { method: "POST", pathname: "/studio/v1/runs", principal: EVERYTHING, owner: OWNER },
      { policy: {} as OmegaAccessPolicy },
    );
    expect(codeOf(result)).toBe("missing_grant");
  });

  it("does not let a wildcard role past the person or tenant checks", () => {
    const policy: OmegaAccessPolicy = {
      roles: [{ role: "root", grants: [{ resource: "*", actions: ["*"] }] }],
    };
    const root = person(["root"], { kind: "token" });
    const stop = {
      method: "POST",
      pathname: "/studio/v1/deployment/stop",
      principal: root,
      owner: OWNER,
    };
    expect(codeOf(authorizeSwarmRouteRequest(stop, { policy }))).toBe("human_required");
    expect(
      codeOf(authorizeSwarmRouteRequest({ ...stop, owner: { tenantId: "tenant-b" } }, { policy })),
    ).toBe("tenant_mismatch");
  });

  it("reads the method in any case and ignores the query when matching", () => {
    expect(codeOf(ask("post", "/studio/v1/runs/x1/fork?dryRun=1"))).toBe("granted");
  });

  it("refuses an id that does not decode", () => {
    expect(codeOf(ask("POST", "/studio/v1/runs/%E0%A4%A/cancel"))).toBe("invalid_request");
  });

  it.each([
    ["no id", { id: "" }],
    ["no tenant", { tenantId: "" }],
    ["an unknown kind", { kind: "root" as never }],
    ["roles that are no list", { roles: "swarm:admin" as never }],
    ["scopes that are no list", { scopes: "*" as never }],
  ])("treats a principal with %s as unauthenticated", (_name, extra) => {
    expect(codeOf(ask("POST", "/studio/v1/runs", { principal: person(ALL_ROLES, extra) }))).toBe(
      "unauthenticated",
    );
  });

  it("does not read a principal's kind or tenant from its prototype", () => {
    const inherited = Object.assign(Object.create({ kind: "user", tenantId: "tenant-a" }), {
      id: "eve",
      roles: ALL_ROLES,
    });
    expect(codeOf(ask("POST", "/studio/v1/runs", { principal: inherited }))).toBe(
      "unauthenticated",
    );
  });
});

describe("tenant and organization scope", () => {
  const run = (principal: SwarmPrincipal, owner: { tenantId: string; orgId?: string }) =>
    codeOf(ask("POST", "/studio/v1/runs", { principal, owner }));

  it("needs the organization to match on both sides", () => {
    const inOrg = person(["swarm:runner"], { orgId: "org-1" });
    expect(run(inOrg, { tenantId: "tenant-a", orgId: "org-1" })).toBe("granted");
    expect(run(inOrg, { tenantId: "tenant-a", orgId: "org-2" })).toBe("tenant_mismatch");
    expect(run(inOrg, OWNER)).toBe("tenant_mismatch");
    expect(run(person(["swarm:runner"]), { tenantId: "tenant-a", orgId: "org-1" })).toBe(
      "tenant_mismatch",
    );
  });

  it("also holds for reads", () => {
    expect(
      codeOf(ask("GET", "/studio/v1/runs/x1/stream", { owner: { tenantId: "tenant-b" } })),
    ).toBe("tenant_mismatch");
  });
});

describe("read-only callers", () => {
  const observer = person(["swarm:observer"]);

  it("may read and stream", () => {
    for (const path of [
      "/studio/v1/runs/x1/stream",
      "/studio/v1/interrupts/stream",
      "/studio/v1/threads/x1/stream",
    ]) {
      expect(codeOf(ask("GET", path, { principal: observer }))).toBe("read");
    }
  });

  it("may subscribe to an A2A task over REST", () => {
    expect(codeOf(ask("POST", "/a2a/x1/v1/tasks/x1:subscribe", { principal: observer }))).toBe(
      "exempt",
    );
  });

  it("may send the reads that travel as POST", () => {
    for (const route of SWARM_RBAC_EXEMPT_ROUTES) {
      expect(
        codeOf(ask(route.method, concrete(route.path), { principal: observer })),
        key(route),
      ).toBe("exempt");
    }
  });

  it("keeps a worker credential off the exempt routes", () => {
    const worker = person(["swarm:worker"], { kind: "worker" });
    expect(codeOf(ask("POST", "/studio/v1/threads/count", { principal: worker }))).toBe(
      "principal_kind_not_allowed",
    );
  });
});

describe("workers", () => {
  const worker = person(ALL_ROLES, { kind: "worker" });

  it("may do worker work and nothing an operator does", () => {
    expect(codeOf(ask("POST", "/swarm/v1/complete", { principal: worker }))).toBe("granted");
    expect(codeOf(ask("POST", "/swarm/v1/swarms/x1/stop", { principal: worker }))).toBe(
      "principal_kind_not_allowed",
    );
    expect(codeOf(ask("POST", "/studio/v1/approvals/x1/decide", { principal: worker }))).toBe(
      "principal_kind_not_allowed",
    );
  });
});

describe("what a worker reads", () => {
  const worker = person(ALL_ROLES, { kind: "worker" });

  it.each([
    "/swarm/v1/swarms/x1/events",
    "/swarm/v1/swarms/x1/members",
    "/swarm/v1/swarms/x1/demand",
    "/agent-mailboxes/x1/events",
  ])("includes %s", (path) => {
    expect(codeOf(ask("GET", path, { principal: worker }))).toBe("read");
  });

  it.each([
    "/studio/v1/approvals",
    "/studio/v1/runs/x1/stream",
    "/swarm/v1/swarms/x1/results",
    "/swarm/v1/swarms/x1/receipts",
  ])("excludes %s", (path) => {
    expect(codeOf(ask("GET", path, { principal: worker }))).toBe("principal_kind_not_allowed");
  });
});

describe("decisions that ride on a run route", () => {
  const resume = "/studio/v1/runs/x1/resume";
  const operator = person(["swarm:operator"]);
  const both = person(["swarm:operator", "swarm:approver"]);

  it("takes a request as deciding unless the server says it is not", () => {
    expect(codeOf(ask("POST", resume, { principal: operator }))).toBe("missing_grant");
    expect(codeOf(ask("POST", resume, { principal: operator, carriesDecision: false }))).toBe(
      "granted",
    );
    expect(codeOf(ask("POST", resume, { principal: both }))).toBe("granted");
  });

  it("lets a machine resume only when no decision is carried", () => {
    const machine = person(["swarm:operator", "swarm:approver"], { kind: "service" });
    expect(codeOf(ask("POST", resume, { principal: machine }))).toBe("human_required");
    expect(codeOf(ask("POST", resume, { principal: machine, carriesDecision: false }))).toBe(
      "granted",
    );
  });

  it("does not let an approver alone resume a run", () => {
    expect(codeOf(ask("POST", resume, { principal: person(["swarm:approver"]) }))).toBe(
      "missing_grant",
    );
  });
});

describe("A2A and MCP methods", () => {
  const observer = person(["swarm:observer"]);
  const token = person(["swarm:operator"], { kind: "token" });

  it.each([
    ["/a2a/x1", "GetTask"],
    ["/mcp", "tools/list"],
    ["/mcp/x1", "initialize"],
  ])("%s %s is a read", (path, rpcMethod) => {
    expect(codeOf(ask("POST", path, { principal: observer, rpcMethod }))).toBe("granted");
  });

  it("asks for cancel only on a cancel", () => {
    expect(codeOf(ask("POST", "/a2a/x1", { principal: token, rpcMethod: "tasks/cancel" }))).toBe(
      "granted",
    );
    expect(
      codeOf(
        ask("POST", "/a2a/x1", { principal: person(["swarm:runner"]), rpcMethod: "CancelTask" }),
      ),
    ).toBe("missing_grant");
  });

  it("asks a person for a send that may decide", () => {
    expect(codeOf(ask("POST", "/mcp", { principal: token, rpcMethod: "tools/call" }))).toBe(
      "human_required",
    );
    expect(
      codeOf(
        ask("POST", "/mcp", { principal: token, rpcMethod: "tools/call", carriesDecision: false }),
      ),
    ).toBe("granted");
  });

  it("asks the most for an unknown or missing method", () => {
    for (const rpcMethod of [undefined, "tasks/explode"]) {
      expect(
        codeOf(
          ask("POST", "/a2a/x1", {
            principal: person(["swarm:runner"]),
            ...(rpcMethod ? { rpcMethod } : {}),
          }),
        ),
      ).toBe("missing_grant");
    }
  });

  it("believes a REST path over the method the caller names", () => {
    const result = ask("POST", "/a2a/x1/v1/tasks/x1:cancel", {
      principal: observer,
      rpcMethod: "GetTask",
    });
    expect(codeOf(result)).toBe("missing_grant");
  });
});

describe("deleting a preset together with its threads", () => {
  const policy: OmegaAccessPolicy = {
    roles: [{ role: "editor", grants: [{ resource: "swarm.project", actions: ["write"] }] }],
  };
  const remove = (pathname: string, search?: string) =>
    authorizeSwarmRouteRequest(
      {
        method: "DELETE",
        pathname,
        principal: person(["editor"]),
        owner: OWNER,
        ...(search ? { search } : {}),
      },
      { policy },
    ).code;

  it.each([
    ["/studio/v1/presets/x1", "?deleteThreads=true"],
    ["/assistants/x1", "?delete_threads=true"],
  ])("needs thread deletion too on %s", (path, search) => {
    expect(remove(path)).toBe("granted");
    expect(remove(path, search)).toBe("missing_grant");
    expect(remove(`${path}${search}`)).toBe("missing_grant");
  });
});

describe("resource and credential scoping", () => {
  const policy: OmegaAccessPolicy = {
    roles: [
      {
        role: "one-run",
        grants: [{ resource: "swarm.run", actions: ["cancel"], resourceIds: ["run 7"] }],
      },
    ],
  };
  const cancel = (pathname: string) =>
    authorizeSwarmRouteRequest(
      { method: "POST", pathname, principal: person(["one-run"]), owner: OWNER },
      { policy },
    ).code;

  it("holds an id-scoped grant to its own id", () => {
    expect(cancel("/studio/v1/runs/run%207/cancel")).toBe("granted");
    expect(cancel("/studio/v1/runs/run%208/cancel")).toBe("missing_grant");
  });

  it("refuses an id-scoped grant on a bulk route", () => {
    expect(cancel("/studio/v1/runs/cancel")).toBe("missing_grant");
  });

  it("decides a thread's run on the thread, never on a run grant of the same id", () => {
    const sameId: OmegaAccessPolicy = {
      roles: [
        {
          role: "one-run",
          grants: [{ resource: "swarm.run", actions: ["*"], resourceIds: ["x1"] }],
        },
      ],
    };
    const result = authorizeSwarmRouteRequest(
      {
        method: "POST",
        pathname: "/studio/v1/threads/x1/runs",
        principal: person(["one-run"]),
        owner: OWNER,
        carriesDecision: false,
      },
      { policy: sameId },
    );
    expect(result.code).toBe("missing_grant");
  });

  it("narrows a role by the credential's scopes", () => {
    const scoped = (scopes: readonly string[]) =>
      codeOf(
        ask("POST", "/studio/v1/runs/x1/cancel", {
          principal: person(["swarm:operator"], { scopes }),
        }),
      );
    expect(scoped(["swarm.run:cancel"])).toBe("granted");
    expect(scoped(["*"])).toBe("granted");
    expect(scoped(["swarm.run:create"])).toBe("missing_scope");
    expect(scoped([])).toBe("missing_scope");
  });

  it("never widens a role by a scope", () => {
    const principal = person(["swarm:observer"], { scopes: ["*"] });
    expect(codeOf(ask("POST", "/studio/v1/runs", { principal }))).toBe("missing_grant");
  });
});

describe("denial and audit records", () => {
  it("answers a structured body that names no one", () => {
    const result = ask("POST", "/studio/v1/runs/x1/cancel", {
      principal: person(["swarm:observer"]),
    });
    expect(result.allowed).toBe(false);
    if (result.allowed) return;
    expect(result.body).toEqual({
      error: { code: "missing_grant", message: "Your role does not allow this." },
    });
    expect(JSON.stringify(result.body)).not.toMatch(/ada|tenant-a|observer/);
    expect(result.authorizations).toMatchObject([
      {
        principalId: "ada",
        resource: "swarm.run",
        action: "cancel",
        resourceId: "x1",
        decision: "deny",
      },
    ]);
  });

  it("records one authorization for each requirement", () => {
    const result = ask("POST", "/studio/v1/threads/import");
    expect(
      result.allowed &&
        result.authorizations.map(({ resource, action }) => `${resource}:${action}`),
    ).toEqual(["swarm.thread:write", "swarm.run:create"]);
  });
});
