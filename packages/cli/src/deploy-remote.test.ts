import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployRemoteCommand } from "./deploy-remote.js";

// Deterministic transport fixtures only: no Docker, EE checkout, provider or network.
const TOKEN = "fixture-control-plane-bearer";
const BASE = "https://cp.example/omega/api";
const COLLECTION = `${BASE}/workspace/deployments`;
const VIEW = {
  id: "dep-123", name: "sample", revision: 2, status: "live", url: "http://127.0.0.1:32000",
  studioUrl: null, message: null as string | null, liveRevision: 2, urlReach: "deployment-host",
  urlNote: "Reachable from the deployment host only."
};
const HEALTH = { health: { status: "ok", httpStatus: 200, revision: 2, checkedAt: "2026-10-31T10:00:00Z" }, liveRevision: 2 };
const DISCLOSURE = "Run self-hosted Deployments only on a dedicated deploy-engine host you own, not shared with other workloads or tenants. Until a separate control daemon ships, the server and its deploy engine are root-equivalent on that host. Each deployment's outbound network is isolated in its own network namespace, which is on by default.";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
async function args(action = "status", extra: string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-remote-manage-"));
  directories.push(dir);
  const file = path.join(dir, "token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  // This directory deliberately has no project: management must not bundle or inspect one.
  return [action, "--control-plane", BASE, "--token-file", file, "--name", "sample", "--project", dir, ...extra];
}
function transport(health = HEALTH, detail = VIEW) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === COLLECTION && init?.method === "GET") return json({ deployments: [VIEW] });
    if (url === `${COLLECTION}/dep-123` && init?.method === "GET") return json(detail);
    if (url === `${COLLECTION}/dep-123/health` && init?.method === "GET") return json(health);
    throw new Error("Unexpected fixture request");
  });
}

describe("remote management through existing deploy verbs", () => {
  it("resolves a workspace name to its id, gets detail and health, and needs no local project", async () => {
    const fetchSpy = transport();
    const run = capture();
    expect(await deployCommand(await args("status", ["--json"]), run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ deployment: VIEW, ...HEALTH });
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [COLLECTION, "GET"], [`${COLLECTION}/dep-123`, "GET"], [`${COLLECTION}/dep-123/health`, "GET"]
    ]);
    for (const [, init] of fetchSpy.mock.calls) {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(run.out.join("\n")).not.toContain(TOKEN);
  });

  it("prints revision, health and host reach without claiming a public URL", async () => {
    transport();
    const run = capture();
    expect(await deployCommand(await args(), run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).toContain("sample: revision 2 live");
    expect(text).toContain("health ok");
    expect(text).toContain(VIEW.urlNote);
  });

  it.each([
    ["unreachable", null, null, "live", 2],
    ["starting", 503, 2, "live", 2],
    ["ok", 200, 1, "live", 2],
    ["ok", 200, 2, "failed", 2],
    ["ok", 200, 2, "live", null]
  ])("returns nonzero for health %s / %s / revision %s, deployment %s / live %s", async (status, httpStatus, revision, deploymentStatus, liveRevision) => {
    transport({ ...HEALTH, liveRevision, health: { ...HEALTH.health, status, httpStatus, revision } } as typeof HEALTH,
      { ...VIEW, status: deploymentStatus } as typeof VIEW);
    const run = capture();
    expect(await deployCommand(await args("status", ["--json"]), run.io)).toBe(1);
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ health: { status, httpStatus, revision }, liveRevision });
  });

  it("requires --yes before reading credentials or making a teardown request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const run = capture();
    expect(await deployCommand(["teardown", "--control-plane", BASE, "--token-file", "/missing/token", "--name", "sample"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("--yes");
    expect(run.err.join("\n")).not.toContain("permanently");
    expect(run.err.join("\n")).not.toContain("ENOENT");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("initializes an own false confirmation unless --yes is supplied", () => {
    const flags = ["teardown", "--control-plane", BASE, "--token-file", "/missing/token", "--name", "sample"];
    const parsed = parseDeployArgs(flags);
    expect(Object.getOwnPropertyDescriptor(parsed, "yes")?.value).toBe(false);
    expect(parseDeployArgs([...flags, "--yes"]).yes).toBe(true);
  });

  it.each(["command", "library"])("refuses inherited confirmation before credential reads in a %s invocation", async (kind) => {
    const flags = ["teardown", "--control-plane", BASE, "--token-file", "/missing/token", "--name", "sample"];
    const parsed = parseDeployArgs(flags);
    // A library caller can supply an argument object without the optional own field.
    Reflect.deleteProperty(parsed, "yes");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "yes");
    const run = capture();
    let code: number | undefined, error: unknown;
    try {
      Object.defineProperty(Object.prototype, "yes", { value: true, configurable: true, writable: true });
      if (kind === "command") code = await deployCommand(flags, run.io);
      else {
        try { await deployRemoteCommand(parsed, run.io); } catch (caught) { error = caught; }
      }
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "yes");
      else Object.defineProperty(Object.prototype, "yes", previous);
    }
    if (kind === "command") {
      expect(code).toBe(1);
      expect(run.err.join("\n")).toContain("--yes");
    } else {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("--yes");
    }
    expect(run.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["deleting", "completed"])("sends an authenticated idempotent DELETE and reports %s accurately", async (status) => {
    const fetchSpy = transport();
    fetchSpy.mockImplementation(async (input, init) => {
      if (String(input) === COLLECTION) return json({ deployments: [VIEW] });
      if (String(input) === `${COLLECTION}/dep-123` && init?.method === "DELETE") return json({
        deployment: { id: VIEW.id, name: VIEW.name },
        operation: { id: "del-1", kind: "delete", status, idempotencyKey: new Headers(init.headers).get("idempotency-key") },
        ...(status === "completed" ? { deleted: { id: VIEW.id, name: VIEW.name, containers: 1, images: 1, volume: true } } : {})
      }, 202);
      throw new Error("Unexpected fixture request");
    });
    const run = capture();
    expect(await deployCommand(await args("teardown", ["--yes"]), run.io)).toBe(0);
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([[COLLECTION, "GET"], [`${COLLECTION}/dep-123`, "DELETE"]]);
    const init = fetchSpy.mock.calls[1]![1]!;
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(new Headers(init.headers).get("idempotency-key")).toMatch(/^omega-teardown-[a-f0-9-]+$/);
    expect(init.redirect).toBe("error");
    const text = run.out.join("\n");
    expect(text).toContain(status === "deleting" ? "Teardown accepted" : "Removed sample");
    if (status === "deleting") expect(text).not.toContain("Removed");
    expect(text).not.toContain(TOKEN);
  });

  it("returns a sanitized JSON delete receipt and uses a fresh key for a new invocation", async () => {
    const keys: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.method === "GET") return json({ deployments: [VIEW] });
      const key = new Headers(init?.headers).get("idempotency-key")!;
      keys.push(key);
      return json({ deployment: { id: VIEW.id, name: VIEW.name }, operation: { id: "del-1", kind: "delete", status: "deleting", idempotencyKey: key }, accessToken: TOKEN }, 202);
    });
    const flags = await args("teardown", ["--yes", "--json"]);
    for (let i = 0; i < 2; i++) {
      const run = capture();
      expect(await deployCommand(flags, run.io)).toBe(0);
      expect(JSON.parse(run.out.join("\n"))).toMatchObject({ deployment: { id: VIEW.id, name: VIEW.name }, operation: { status: "deleting", idempotencyKey: keys[i] } });
      expect(run.out.join("\n")).not.toContain(TOKEN);
    }
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([401, 403, 404, 409, 503])("reports HTTP %s without leaking a server-echoed bearer", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ error: { message: TOKEN } }, status));
    const run = capture();
    expect(await deployCommand(await args(), run.io)).toBe(1);
    expect(run.err.join("\n")).toContain(`(${status})`);
    if (status === 401 || status === 403) expect(run.err.join("\n")).toContain("--token-file");
    expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
  });

  it.each([{ deployments: [] }, { deployments: [VIEW, { ...VIEW, id: "dep-other" }] }])("refuses absent or ambiguous exact names without deleting", async ({ deployments }) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ deployments }));
    const run = capture();
    expect(await deployCommand(await args("teardown", ["--yes"]), run.io)).toBe(1);
    expect(run.err.join("\n")).toContain(deployments.length === 0 ? "No deployment named sample" : "More than one deployment named sample");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("fails closed on malformed collection, detail, health and delete receipts", async () => {
    for (const bad of ["collection", "detail", "health", "delete"]) {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input) === COLLECTION) return json(bad === "collection" ? {} : { deployments: [VIEW] });
        if (init?.method === "DELETE") return json({ operation: { status: "mystery" } }, 202);
        if (String(input).endsWith("/health")) return json({ health: { status: "ok" } });
        return json(bad === "detail" ? {} : VIEW);
      });
      const run = capture();
      expect(await deployCommand(await args(bad === "delete" ? "teardown" : "status", bad === "delete" ? ["--yes"] : []), run.io), bad).toBe(1);
      expect(run.err.join("\n"), bad).toContain("invalid");
    }
  });

  it("does not print unknown detail fields or network exception secrets", async () => {
    transport(HEALTH, { ...VIEW, accessToken: TOKEN } as typeof VIEW);
    const run = capture();
    expect(await deployCommand(await args("status", ["--json"]), run.io)).toBe(0);
    expect(run.out.join("\n")).not.toContain(TOKEN);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(`request failed ${TOKEN}`));
    const failed = capture();
    expect(await deployCommand(await args(), failed.io)).toBe(1);
    expect(failed.err.join("\n")).toContain("did not answer");
    expect(failed.err.join("\n")).not.toContain(TOKEN);
  });

  it("refuses redirects rather than following them with credentials", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } }));
    const run = capture();
    expect(await deployCommand(await args(), run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("(302)");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![1]?.redirect).toBe("error");
  });

  it("rejects missing names, local-only data retention and contradictory targets before any request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    expect(() => parseDeployArgs(["status", "--control-plane", BASE, "--token-file", "token"])).toThrow("--name");
    expect(() => parseDeployArgs(["status", "--control-plane", BASE, "--token-file", "token", "--name", "../bad"])).toThrow("--name");
    expect(() => parseDeployArgs(["teardown", "--control-plane", BASE, "--token-file", "token", "--name", "sample", "--yes", "--keep-data"])).toThrow("--keep-data");
    for (const targets of [["--local-docker", "--control-plane", BASE], ["--control-plane", BASE, "--local-docker"]]) {
      expect(() => parseDeployArgs(["teardown", ...targets, "--token-file", "token", "--name", "sample", "--yes"])).toThrow("one target");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("preserves URL security and reads the platform key file (not a hosted refusal) for both remote verbs before token reads", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    for (const action of ["status", "teardown"]) {
      for (const [url, message] of [["https://u:p@cp.example", "without credentials"], ["http://cp.example", "must use https"]]) {
        const run = capture();
        expect(await deployCommand([action!, "--control-plane", url!, "--token-file", "/missing/token", "--name", "sample", "--yes"], run.io)).toBe(1);
        expect(run.err.join("\n")).toContain(message);
        expect(run.err.join("\n")).not.toContain("u:p");
        expect(run.err.join("\n")).not.toContain("ENOENT");
      }
    }
    const platform = capture();
    platform.io.env = { OMEGA_PLATFORM_FA_URL: "https://api.futureagi.com" }; // the sign-in origin is the control plane's own
    expect(await deployCommand(["status", "--control-plane", "https://api.futureagi.com", "--token-file", "/missing/token", "--name", "sample"], platform.io)).toBe(2);
    expect(platform.err.join("\n")).toContain("Could not read --token-file");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects an empty token without network access", async () => {
    const flags = await args();
    await writeFile(flags[flags.indexOf("--token-file") + 1]!, " \n", { mode: 0o600 });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const run = capture();
    expect(await deployCommand(flags, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("empty");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects unsafe IDs and mismatched deployment identities", async () => {
    for (const id of ["..", "a/b", "a%2fb"]) {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ deployments: [{ ...VIEW, id }] }));
      const run = capture();
      expect(await deployCommand(await args("teardown", ["--yes"]), run.io)).toBe(1);
      expect(run.err.join("\n")).toContain("invalid");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      fetchSpy.mockRestore();
    }
    transport(HEALTH, { ...VIEW, id: "different" });
    const run = capture();
    expect(await deployCommand(await args(), run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("invalid");
  });

  it("does not call a changing live revision healthy", async () => {
    transport(HEALTH, { ...VIEW, liveRevision: 1 });
    const run = capture();
    expect(await deployCommand(await args(), run.io)).toBe(1);
  });

  it("redacts echoed bearers in allowlisted fields while preserving valid JSON", async () => {
    transport(HEALTH, { ...VIEW, message: `server echoed ${TOKEN}` } as typeof VIEW);
    const run = capture();
    expect(await deployCommand(await args("status", ["--json"]), run.io)).toBe(0);
    expect(JSON.parse(run.out.join("\n")).deployment.message).toBe("server echoed [redacted]");
    expect(run.out.join("\n")).not.toContain(TOKEN);
  });

  it("does not claim completion for a wrong delete target, key or missing deleted receipt", async () => {
    for (const bad of ["target", "key", "deleted"]) {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        if (init?.method === "GET") return json({ deployments: [VIEW] });
        const target = { id: VIEW.id, name: VIEW.name };
        return json({
          deployment: bad === "target" ? { ...target, id: "another" } : target,
          operation: { id: "del-1", kind: "delete", status: "completed", idempotencyKey: bad === "key" ? "wrong" : new Headers(init?.headers).get("idempotency-key") },
          ...(bad === "deleted" ? {} : { deleted: { ...target, containers: 1, images: 1, volume: true } })
        }, 202);
      });
      const run = capture();
      expect(await deployCommand(await args("teardown", ["--yes"]), run.io)).toBe(1);
      expect(run.err.join("\n")).toContain("invalid");
      expect(run.out.join("\n")).not.toContain("Removed");
      fetchSpy.mockRestore();
    }
  });

  it("rejects invalid names even when RegExp.prototype.test is replaced", () => {
    const test = vi.spyOn(RegExp.prototype, "test").mockReturnValue(true);
    let error: unknown;
    try {
      parseDeployArgs(["status", "--control-plane", BASE, "--token-file", "token", "--name", "../bad"]);
    } catch (caught) { error = caught; }
    finally { test.mockRestore(); }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("--name");
  });

  it.each(["detail", "health", "delete"])("rejects an inherited %s status instead of reporting success", async (kind) => {
    const flags = await args(kind === "delete" ? "teardown" : "status", kind === "delete" ? ["--yes"] : []);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === COLLECTION) return json({ deployments: [VIEW] });
      if (init?.method === "DELETE") return json({
        deployment: { id: VIEW.id, name: VIEW.name },
        operation: { id: "del-1", kind: "delete", idempotencyKey: new Headers(init.headers).get("idempotency-key") },
        deleted: { id: VIEW.id, name: VIEW.name, containers: 1, images: 1, volume: true }
      }, 202);
      if (String(input).endsWith("/health")) return json(kind === "detail" ? HEALTH : {
        health: { httpStatus: 200, revision: 2, checkedAt: HEALTH.health.checkedAt }, liveRevision: 2
      });
      const detail = { ...VIEW };
      if (kind === "detail") Reflect.deleteProperty(detail, "status");
      return json(detail);
    });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "status");
    const run = capture();
    let code: number;
    try {
      Object.defineProperty(Object.prototype, "status", { value: kind === "delete" ? "completed" : kind === "detail" ? "live" : "ok", configurable: true, writable: true });
      code = await deployCommand(flags, run.io);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "status");
      else Object.defineProperty(Object.prototype, "status", previous);
    }
    expect(code).toBe(1);
    expect(run.err.join("\n")).toContain("invalid");
    expect(run.out).toEqual([]);
  });

  it("initializes every optional draft field as an own property", () => {
    const parsed = parseDeployArgs(["--local-docker"]);
    for (const field of ["controlPlane", "tokenFile", "name", "envFile", "port", "baseImage", "yes", "out", "timeoutSeconds"]) {
      expect(Object.hasOwn(parsed, field), field).toBe(true);
    }
  });

  it.each([false, true])("rejects a prototype-supplied target name with explicit consent %s", async (consent) => {
    const flags = await args("teardown", consent ? ["--yes"] : []);
    flags.splice(flags.indexOf("--name"), 2);
    const fetchSpy = transport();
    const run = capture();
    const previousName = Object.getOwnPropertyDescriptor(Object.prototype, "name");
    const previousYes = Object.getOwnPropertyDescriptor(Object.prototype, "yes");
    let code: number;
    try {
      Object.defineProperty(Object.prototype, "name", { value: "sample", configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "yes", { value: true, configurable: true, writable: true });
      code = await deployCommand(flags, run.io);
    } finally {
      if (previousName === undefined) Reflect.deleteProperty(Object.prototype, "name");
      else Object.defineProperty(Object.prototype, "name", previousName);
      if (previousYes === undefined) Reflect.deleteProperty(Object.prototype, "yes");
      else Object.defineProperty(Object.prototype, "yes", previousYes);
    }
    expect(code).toBe(1);
    expect(run.err.join("\n")).toContain("--name");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(run.out).toEqual([]);
  });

  it.each(["status", "teardown"])("rejects inherited listing identities before further %s requests", async (action) => {
    const flags = await args(action, action === "teardown" ? ["--yes"] : []);
    for (const field of ["id", "name"] as const) {
      const item = { ...VIEW };
      Reflect.deleteProperty(item, field);
      const response = json({ deployments: [item] });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, field);
      const run = capture();
      let code: number;
      try {
        Object.defineProperty(Object.prototype, field, { value: VIEW[field], configurable: true, writable: true });
        code = await deployCommand(flags, run.io);
      } finally {
        if (previous === undefined) Reflect.deleteProperty(Object.prototype, field);
        else Object.defineProperty(Object.prototype, field, previous);
      }
      expect(code, field).toBe(1);
      expect(run.err.join("\n"), field).toContain("invalid");
      expect(fetchSpy, field).toHaveBeenCalledTimes(1);
      expect(run.out, field).toEqual([]);
      fetchSpy.mockRestore();
    }
  });

  it.each(["status", "teardown"])("rejects unsafe response IDs with replaced RegExp.prototype.test during %s", async (action) => {
    const flags = await args(action, action === "teardown" ? ["--yes"] : []);
    for (const id of ["..", "a/b", "a%2fb"]) {
      const response = json({ deployments: [{ ...VIEW, id }] });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
      const test = vi.spyOn(RegExp.prototype, "test").mockReturnValue(true);
      const run = capture();
      let code: number;
      try { code = await deployCommand(flags, run.io); }
      finally { test.mockRestore(); }
      expect(code, id).toBe(1);
      expect(run.err.join("\n"), id).toContain("invalid");
      expect(fetchSpy, id).toHaveBeenCalledTimes(1);
      expect(run.out, id).toEqual([]);
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ["detail", "id"], ["detail", "name"], ["detail", "revision"], ["detail", "liveRevision"],
    ["detail", "urlReach"], ["detail", "urlNote"], ["health", "health"], ["health", "liveRevision"],
    ["probe", "httpStatus"], ["probe", "revision"], ["probe", "checkedAt"],
    ["delete", "deployment"], ["delete", "operation"], ["delete", "deleted"],
    ["operation", "id"], ["operation", "kind"], ["operation", "idempotencyKey"],
    ["deleted", "id"], ["deleted", "name"]
  ])("rejects inherited %s.%s response fields", async (kind, field) => {
    const teardown = ["delete", "operation", "deleted"].includes(kind!);
    const flags = await args(teardown ? "teardown" : "status", teardown ? ["--yes"] : []);
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, field!);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === COLLECTION) return json({ deployments: [VIEW] });
      if (String(input).endsWith("/health")) {
        const body = { ...HEALTH, health: { ...HEALTH.health } };
        return polluted(body, kind === "probe" ? body.health : body);
      }
      if (init?.method === "DELETE") {
        const body = {
          deployment: { id: VIEW.id, name: VIEW.name }, deleted: { id: VIEW.id, name: VIEW.name, containers: 1, images: 1, volume: true },
          operation: { id: "del-1", kind: "delete", status: "completed", idempotencyKey: new Headers(init.headers).get("idempotency-key") }
        };
        return polluted(body, kind === "operation" ? body.operation : kind === "deleted" ? body.deleted : body);
      }
      const body = { ...VIEW };
      return kind === "detail" ? polluted(body, body) : json(body);
    });
    function polluted(body: object, holder: object): Response {
      const value = Reflect.get(holder, field!);
      Reflect.deleteProperty(holder, field!);
      const response = json(body);
      Object.defineProperty(Object.prototype, field!, { value, configurable: true, writable: true });
      return response;
    }
    const run = capture();
    let code: number;
    try { code = await deployCommand(flags, run.io); }
    finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, field!);
      else Object.defineProperty(Object.prototype, field!, previous);
    }
    expect(code).toBe(1);
    expect(run.err.join("\n")).toContain("invalid");
    expect(run.out).toEqual([]);
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("documents both remote verbs, confirmation, asynchronous deletion and self-hosted limits", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy status --control-plane");
    expect(help).toContain("omega deploy teardown --control-plane");
    expect(help).toContain("--yes");
    expect(help).toContain("accepted");
    expect(help).toContain(DISCLOSURE);
    expect(help).not.toContain("Self-hosted Deployments is a preview");
  });
});
