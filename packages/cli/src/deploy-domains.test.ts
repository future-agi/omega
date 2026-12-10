import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentControlPlane, DeploymentSummary } from "@omega/agent-server";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { deployDomainsCommand } from "./deploy-domains.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// Loopback-only fetch fixture for the customer contract's custom-domain routes (listWorkspaceDeploymentDomains,
// addWorkspaceDeploymentDomain, verifyWorkspaceDeploymentDomain, removeWorkspaceDeploymentDomain); no daemon, no
// external network.
const BASE = "http://127.0.0.1:43124/omega", ID = "dep-0123456789abcdef", SCHEMA = "omega-workspace-deployments/v1";
const DOMAINS = `/workspace/deployments/${ID}/domains`;
const PENDING = {
  hostname: "app.example.com", deploymentId: ID, certificate: "none", certificateExpiresAt: null, certificateCheckedAt: null, state: "pending",
  verification: { type: "TXT", name: "_omega-challenge.app.example.com", value: "omega-verify=4f1c2b9e" }
};
const ATTACHED = {
  hostname: "www.example.com", deploymentId: ID, certificate: "active", certificateExpiresAt: "2027-02-01T00:00:00.000Z", certificateCheckedAt: "2026-11-18T10:00:00.000Z", state: "attached"
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
async function remote(command: readonly string[], flags: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-domains-")); directories.push(dir);
  const file = path.join(dir, "token"), token = `tok-${randomUUID()}`; await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { file, token, args: ["domains", ...command, "--control-plane", BASE, "--token-file", file, "--name", "sample", ...flags] };
}
type Request = { url: URL; method: string; headers: Headers; body: unknown };
type Reply = { body?: unknown; status?: number; error?: Error };
function stub(handle: (request: Request) => Reply | undefined = () => undefined) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const request = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
    requests.push(request);
    const route = url.pathname.substring(new URL(BASE).pathname.length), custom = route.startsWith(DOMAINS) ? handle(request) : undefined;
    let reply: Reply;
    if (custom !== undefined) reply = custom;
    else if (route === "/workspace/deployments") reply = { body: { deployments: [{ id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1 }] } };
    else if (route === DOMAINS && request.method === "GET") reply = { body: { schemaVersion: SCHEMA, domains: [PENDING, ATTACHED] } };
    else if (route === DOMAINS && request.method === "POST") reply = { status: 201, body: { schemaVersion: SCHEMA, ...PENDING } };
    else if (route === `${DOMAINS}/app.example.com/verify`) reply = { body: { schemaVersion: SCHEMA, ...PENDING, state: "attached", certificate: "pending", verification: undefined } };
    else if (route === `${DOMAINS}/app.example.com` && request.method === "DELETE") reply = { body: { schemaVersion: SCHEMA, hostname: "app.example.com", deploymentId: ID, removed: true } };
    else throw new Error(`Unexpected fixture route ${request.method} ${route}`);
    if (reply.error !== undefined) throw reply.error;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return requests;
}
const domainCalls = (requests: readonly Request[]) => requests.filter((request) => request.url.pathname.includes("/domains"));
const refusal = (status: number, code: string, message = `refused: ${code}`): Reply => ({ status, body: { code, message, error: { code, message } } });

describe("omega deploy domains", () => {
  it("advertises list, add, verify and remove with their options, and documents --idempotency-key for deploy", () => {
    const help = deployHelp();
    for (const text of ["omega deploy domains list", "omega deploy domains add <hostname>", "omega deploy domains verify <hostname>",
      "omega deploy domains remove <hostname>", "--idempotency-key <key>"]) expect(help).toContain(text);
    expect(help).toMatch(/domains remove <hostname>[^\n]*--yes/);
    expect(OPTION_SOURCES.some((row) => row.options.includes("--idempotency-key") && (row.families ?? []).includes("deploy"))).toBe(true);
  });

  it("list prints hostname, verification, certificate and the DNS record to create, from one GET", async () => {
    const requests = stub(), input = await remote(["list"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(domainCalls(requests).map((request) => request.method)).toEqual(["GET"]);
    expect(domainCalls(requests)[0]!.headers.get("idempotency-key")).toBeNull();
    const text = run.out.join("\n");
    expect(text).toMatch(/HOSTNAME\s+VERIFICATION\s+CERTIFICATE\s+DNS RECORD/);
    expect(text).toMatch(/app\.example\.com\s+pending\s+none\s+TXT _omega-challenge\.app\.example\.com omega-verify=4f1c2b9e/);
    expect(text).toMatch(/www\.example\.com\s+verified\s+active\s+-/);
    expect(run.err).toEqual([]);
  });

  it("list --json prints the deployment and its typed domains as one object", async () => {
    stub(); const input = await remote(["list"], ["--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0]!)).toEqual({ deployment: { id: ID, name: "sample" }, domains: [PENDING, { ...ATTACHED, verification: null }] });
  });

  it("add validates the hostname before any request (exit 2) and never reads the token", async () => {
    const requests = stub();
    for (const bad of ["https://app.example.com", "app.example.com/x", "app.example.com:443", "*.example.com", "203.0.113.7", "localhost", "a_b.example.com"]) {
      const run = capture();
      const args = ["domains", "add", bad, "--control-plane", BASE, "--token-file", "/fixed-fake-missing-token", "--name", "sample"];
      expect(await deployCommand(args, run.io), bad).toBe(2);
      expect(run.err.join("\n"), bad).toMatch(/hostname/i);
      expect(run.out, bad).toEqual([]);
    }
    expect(requests).toHaveLength(0);
  });

  it("add sends one POST with the lowercased hostname and a fresh UUID Idempotency-Key, and prints the DNS instructions", async () => {
    const requests = stub(), input = await remote(["add", "App.Example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const posts = domainCalls(requests);
    expect(posts.map((request) => request.method)).toEqual(["POST"]);
    expect(posts[0]!.body).toEqual({ hostname: "app.example.com" });
    const key = posts[0]!.headers.get("idempotency-key");
    expect(key).toMatch(UUID);
    const text = run.out.join("\n");
    expect(text).toContain("app.example.com");
    expect(text).toMatch(/TXT/);
    expect(text).toContain("_omega-challenge.app.example.com");
    expect(text).toContain("omega-verify=4f1c2b9e");
    expect(text).toContain("omega deploy domains verify");
    expect(text).toContain(key!);
  });

  it("add --idempotency-key sends that key, and --json reports it with the claim", async () => {
    const requests = stub(), input = await remote(["add", "app.example.com"], ["--idempotency-key", "replay-key-7", "--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(domainCalls(requests)[0]!.headers.get("idempotency-key")).toBe("replay-key-7");
    expect(JSON.parse(run.out[0]!)).toEqual({ deployment: { id: ID, name: "sample" }, domain: { ...PENDING }, created: true, idempotencyKey: "replay-key-7" });
  });

  it("add --idempotency-key=<key> takes a key that starts with dashes", async () => {
    const requests = stub(), input = await remote(["add", "app.example.com"], ["--idempotency-key=--retry-1"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(domainCalls(requests)[0]!.headers.get("idempotency-key")).toBe("--retry-1");
  });

  it("add that fails in transit is not retried and names the key that replays it", async () => {
    const requests = stub((request) => request.method === "POST" ? { error: new TypeError("socket hang up") } : undefined);
    const input = await remote(["add", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    const posts = domainCalls(requests);
    expect(posts).toHaveLength(1);
    const key = posts[0]!.headers.get("idempotency-key")!;
    expect(run.err.join("\n")).toContain(`--idempotency-key ${key}`);
  });

  it.each([
    ["domain_taken", /another deployment/i],
    ["idempotency_conflict", /another hostname/i],
    ["limit_reached", /20/]
  ])("add refused with 409 %s exits 1 with a clear line", async (code, pattern) => {
    const requests = stub((request) => request.method === "POST" ? refusal(409, code) : undefined);
    const input = await remote(["add", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(domainCalls(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toMatch(pattern);
  });

  it("only owners and admins may change domains: role_forbidden is said plainly", async () => {
    stub((request) => request.method === "POST" ? refusal(403, "role_forbidden") : undefined);
    const input = await remote(["add", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/owners and admins/i);
  });

  it("verify sends one POST without an Idempotency-Key and prints the status", async () => {
    const requests = stub(), input = await remote(["verify", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const posts = domainCalls(requests);
    expect(posts.map((request) => `${request.method} ${request.url.pathname}`)).toEqual([`POST /omega${DOMAINS}/app.example.com/verify`]);
    expect(posts[0]!.headers.get("idempotency-key")).toBeNull();
    const text = run.out.join("\n");
    expect(text).toMatch(/app\.example\.com/);
    expect(text).toMatch(/verified/i);
    expect(text).toMatch(/certificate pending/i);
  });

  it("verify answered 502 exits 1 once, without a retry, saying the claim stays pending", async () => {
    const requests = stub((request) => request.method === "POST" ? refusal(502, "domain_attach_failed") : undefined);
    const input = await remote(["verify", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(domainCalls(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toMatch(/could not attach app\.example\.com/i);
    expect(run.err.join("\n")).toMatch(/try again later/i);
  });

  it("verify whose DNS lookup failed (503 dns_unavailable) exits 1 once: the DNS resolver failed; try again later", async () => {
    const requests = stub((request) => request.method === "POST" ? refusal(503, "dns_unavailable") : undefined);
    const input = await remote(["verify", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(domainCalls(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("the DNS resolver failed; try again later");
  });

  it("verify before the TXT record is published (409 domain_unverified) exits 1 and says to publish it", async () => {
    stub((request) => request.method === "POST" ? refusal(409, "domain_unverified") : undefined);
    const input = await remote(["verify", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/TXT record/);
  });

  it("remove without --yes exits 2 and sends nothing", async () => {
    const requests = stub(), input = await remote(["remove", "app.example.com"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(requests).toHaveLength(0);
    expect(run.err.join("\n")).toMatch(/--yes/);
  });

  it("remove --yes sends one DELETE without an Idempotency-Key", async () => {
    const requests = stub(), input = await remote(["remove", "app.example.com"], ["--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const calls = domainCalls(requests);
    expect(calls.map((request) => `${request.method} ${request.url.pathname}`)).toEqual([`DELETE /omega${DOMAINS}/app.example.com`]);
    expect(calls[0]!.headers.get("idempotency-key")).toBeNull();
    expect(run.out.join("\n")).toMatch(/Removed app\.example\.com/);
  });

  it("remove of an absent domain (404 not_found) exits 1: no such domain on this deployment", async () => {
    const requests = stub((request) => request.method === "DELETE" ? refusal(404, "not_found") : undefined);
    const input = await remote(["remove", "app.example.com"], ["--yes", "--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(domainCalls(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("no such domain on this deployment");
    expect(run.out).toEqual([]);
  });

  it.each([
    [["verify", "app.example.com", "--idempotency-key", "k"]],
    [["remove", "app.example.com", "--yes", "--idempotency-key", "k"]],
    [["list", "--idempotency-key", "k"]],
    [["add", "app.example.com", "--yes"]],
    [["list", "app.example.com"]],
    [["add"]],
    [["rename", "app.example.com"]]
  ])("refuses %j before any request (exit 2)", async (command) => {
    const requests = stub(), input = await remote(command), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(requests).toHaveLength(0);
  });

  it("masks the bearer token in every printed line, text and JSON, even when the control plane echoes it", async () => {
    let token = "";
    stub((request) => request.method === "GET" ? { body: { schemaVersion: SCHEMA, domains: [{ ...PENDING, verification: { ...PENDING.verification, value: `omega-verify=${token}` } }] } }
      : refusal(409, "domain_taken", `held by ${token}`));
    for (const [command, flags, exit, shown] of [[["list"], [], 0, "omega-verify=[redacted]"], [["list"], ["--json"], 0, "omega-verify=[redacted]"],
      [["add", "app.example.com"], [], 1, "another deployment"]] as const) {
      const input = await remote(command, flags), run = capture(); token = input.token;
      expect(await deployCommand(input.args, run.io)).toBe(exit);
      const printed = [...run.out, ...run.err].join("\n");
      expect(printed).toContain(shown);
      expect(printed).not.toContain(input.token);
    }
  });
});

describe("omega deploy domains: unexpected errors", () => {
  it("prints an unexpected error itself, with control characters removed and the bearer masked, and exits 1", async () => {
    const input = await remote(["list"]), run = capture();
    const sample: DeploymentSummary = {
      id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1,
      revisionCount: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z"
    };
    const unexpected = (method: string) => () => { throw new Error(`unexpected ${method} call`); };
    const client: DeploymentControlPlane = {
      create: unexpected("create"), list: async () => [sample], find: async () => sample, get: unexpected("get"), health: unexpected("health"),
      logs: unexpected("logs"), revisions: unexpected("revisions"), rollback: unexpected("rollback"), rotateToken: unexpected("rotateToken"),
      delete: unexpected("delete"),
      domains: async () => { throw new Error(`list broke ${input.token} \u001b[31mred\u001b[0m`); },
      addDomain: unexpected("addDomain"), verifyDomain: unexpected("verifyDomain"), removeDomain: unexpected("removeDomain")
    };
    const code = await deployDomainsCommand(input.args.slice(1), run.io, createDeployOutputRedactor(), () => client);
    expect(code).toBe(1);
    const text = run.err.join("\n");
    for (const line of run.err) expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(text).toContain("list broke");
    expect(text).toContain("[31mred");
    expect(text).not.toContain(input.token);
  });

  it("masks a bearer that a control character splits, once the control character is removed", async () => {
    const input = await remote(["list"]), run = capture();
    const sample: DeploymentSummary = {
      id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1,
      revisionCount: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z"
    };
    const unexpected = (method: string) => () => { throw new Error(`unexpected ${method} call`); };
    const split = `${input.token.slice(0, 4)}\u001b${input.token.slice(4)}`;
    const client: DeploymentControlPlane = {
      create: unexpected("create"), list: async () => [sample], find: async () => sample, get: unexpected("get"), health: unexpected("health"),
      logs: unexpected("logs"), revisions: unexpected("revisions"), rollback: unexpected("rollback"), rotateToken: unexpected("rotateToken"),
      delete: unexpected("delete"),
      domains: async () => { throw new Error(`list broke ${split}`); },
      addDomain: unexpected("addDomain"), verifyDomain: unexpected("verifyDomain"), removeDomain: unexpected("removeDomain")
    };
    const code = await deployDomainsCommand(input.args.slice(1), run.io, createDeployOutputRedactor(), () => client);
    expect(code).toBe(1);
    const text = run.err.join("\n");
    expect(text).toContain("list broke");
    expect(text).not.toContain(input.token);
  });
});
