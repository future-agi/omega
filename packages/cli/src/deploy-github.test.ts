import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeploymentClient } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

// Loopback-only fetch fixture for the frozen D4/D5 workspace contract; no daemon or external network.
const BASE = "http://127.0.0.1:43123/omega", ID = "dep-0123456789abcdef";
const directories: string[] = [];
const source = { connected: true, installationId: 11, repo: "acme/widget", branch: "trunk", path: ".", previews: true,
  lastCommit: "abcdef0123456789", lastSyncAt: "2026-11-16T10:00:00Z" };
const preview = { pr: 7, title: "Fix widget", branch: "fix-widget", state: "live", url: "https://preview.example.invalid",
  commit: "abcdef0123456789", updatedAt: "2026-11-16T10:00:00Z" };
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function remote(command: readonly string[], flags: readonly string[] = [], base = BASE) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-github-")); directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID(); await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { file, token, args: [...command, "--control-plane", base, "--token-file", file, "--name", "sample", ...flags] };
}
type Request = { url: URL; method: string; headers: Headers; body: unknown };
type Reply = { body?: unknown; status?: number };
function stub(handle: (request: Request) => Reply | undefined = () => undefined, base = BASE) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== new URL(base).origin) throw new Error("Unexpected fixture origin");
    const request = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
    requests.push(request);
    const route = url.pathname.substring(new URL(base).pathname.length), custom = handle(request);
    let reply: Reply;
    if (custom !== undefined) reply = custom;
    else if (route === "/workspace/deployments") reply = { body: { deployments: [{ id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1 }] } };
    else if (route === "/workspace/github/installations") reply = { body: [{ installationId: 11, account: "acme", accountType: "org", repositorySelection: "selected" }] };
    else if (route === "/workspace/github/installations/11/repos") reply = { body: { items: [{ repo: "acme/widget", defaultBranch: "trunk", private: true }] } };
    else if (route === `/workspace/deployments/${ID}/source/github`) reply = request.method === "DELETE" ? { status: 204 } : { body: source };
    else if (route === `/workspace/deployments/${ID}/previews`) reply = { body: [preview, { ...preview, pr: 8, url: undefined, state: "failed", error: "fork_not_built" }] };
    else if (route === `/workspace/deployments/${ID}/previews/7`) reply = request.method === "DELETE" ? { status: 202 } : { body: preview };
    else throw new Error(`Unexpected fixture route ${route}`);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return requests;
}
function route(request: Request, suffix: string) { return request.url.pathname.endsWith(suffix); }

describe("omega deploy github and previews", () => {
  it("advertises every command and its source flags", () => {
    for (const text of ["github connect <owner/repo>", "github status", "github disconnect", "github repos", "previews get <pr>", "previews rm <pr>", "--branch", "--path", "--no-previews", "--installation"]) expect(deployHelp()).toContain(text);
  });
  it("connects an explicit installation, reuses authentication and gives only writes an idempotency key", async () => {
    const requests = stub(), input = await remote(["github", "connect", "acme/widget"], ["--installation", "11", "--branch", "release", "--path", "apps/widget", "--no-previews", "--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const put = requests.find((request) => request.method === "PUT");
    expect(put?.url.pathname).toBe(`/omega/workspace/deployments/${ID}/source/github`);
    expect(put?.body).toEqual({ installationId: 11, repo: "acme/widget", branch: "release", path: "apps/widget", previews: false });
    expect(requests.some((request) => route(request, "/github/installations"))).toBe(false);
    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${input.token}`);
      if (request.method === "GET") expect(request.headers.get("idempotency-key")).toBeNull();
      else expect(request.headers.get("idempotency-key")).toBeTruthy();
    }
    expect(JSON.parse(run.out[0]!)).toEqual({ ...source, idempotencyKey: put?.headers.get("idempotency-key") }); expect(run.err).toEqual([]);
  });
  it("auto-picks across two pages and defaults to the repository branch", async () => {
    const requests = stub((request) => route(request, "/11/repos") ? { body: request.url.searchParams.has("cursor")
      ? { items: [{ repo: "acme/widget", defaultBranch: "trunk", private: true }] }
      : { items: [{ repo: "acme/other", defaultBranch: "main", private: false }], nextCursor: "page/2+" } } : undefined);
    const run = capture(); expect(await deployCommand((await remote(["github", "connect", "acme/widget"])).args, run.io)).toBe(0);
    expect(requests.filter((request) => route(request, "/11/repos"))).toHaveLength(2);
    expect(requests.find((request) => request.url.searchParams.has("cursor"))?.url.searchParams.get("cursor")).toBe("page/2+");
    expect(requests.find((request) => request.method === "PUT")?.body).toEqual({ installationId: 11, repo: "acme/widget", branch: "trunk", path: ".", previews: true });
  });
  it("uses the default branch with an explicit installation too", async () => {
    const requests = stub(), run = capture(); expect(await deployCommand((await remote(["github", "connect", "acme/widget"], ["--installation=11"])).args, run.io)).toBe(0);
    expect(requests.find((request) => request.method === "PUT")?.body).toMatchObject({ branch: "trunk" });
  });
  it.each([[], [{ installationId: 11, account: "acme", accountType: "org", repositorySelection: "selected" }]].map((installations) => ({ installations })))("gives install guidance when no accessible installation owns the repo: $installations", async ({ installations }) => {
    const requests = stub((request) => route(request, "/github/installations") ? { body: installations } : route(request, "/11/repos") ? { body: { items: [] } } : undefined), run = capture();
    expect(await deployCommand((await remote(["github", "connect", "acme/widget"])).args, run.io)).not.toBe(0);
    expect(run.err.join("\n")).toContain("github_app_not_installed"); expect(run.err.join("\n")).toContain("GitHub App");
    expect(requests.some((request) => request.method === "PUT")).toBe(false);
  });
  it("lists ambiguous installations and refuses to connect", async () => {
    const requests = stub((request) => route(request, "/github/installations") ? { body: [11, 22].map((installationId) => ({ installationId, account: "acme", accountType: "org", repositorySelection: "all" })) }
      : route(request, "/22/repos") ? { body: { items: [{ repo: "acme/widget", defaultBranch: "main", private: false }] } } : undefined), run = capture();
    expect(await deployCommand((await remote(["github", "connect", "acme/widget"])).args, run.io)).not.toBe(0);
    expect(run.err.join("\n")).toContain("--installation"); expect(run.err.join("\n")).toContain("11"); expect(run.err.join("\n")).toContain("22");
    expect(requests.some((request) => request.method === "PUT")).toBe(false);
  });
  it("does not hide ambiguity behind an incomplete repository listing", async () => {
    const requests = stub((request) => route(request, "/11/repos") ? { body: { items: [], nextCursor: String(request.url.searchParams.get("cursor") === null ? 1 : Number(request.url.searchParams.get("cursor")) + 1) } } : undefined), run = capture();
    expect(await deployCommand((await remote(["github", "connect", "acme/widget"])).args, run.io)).not.toBe(0);
    expect(requests.filter((request) => route(request, "/11/repos"))).toHaveLength(20);
    expect(requests.some((request) => request.method === "PUT")).toBe(false); expect(run.err.join("\n")).toContain("20");
  });
  it.each([source, { connected: false }, { ...source, error: "repo_not_accessible" }])("renders connected and disconnected status: %j", async (body) => {
    stub((request) => route(request, "/source/github") ? { body } : undefined); const run = capture();
    expect(await deployCommand((await remote(["github", "status"])).args, run.io)).toBe(0);
    expect(run.out.join("\n")).toContain(`connected: ${String(body.connected)}`);
    if (body.connected) for (const text of ["acme/widget", "trunk", "path: .", "previews: true", "abcdef0123456789", "2026-11-16T10:00:00Z"]) expect(run.out.join("\n")).toContain(text);
    if ("error" in body) expect(run.out.join("\n")).toContain(body.error);
  });
  it("disconnects with DELETE, accepts 204 and explains preview teardown", async () => {
    const requests = stub(), run = capture(); expect(await deployCommand((await remote(["github", "disconnect"], ["--yes"])).args, run.io)).toBe(0);
    const request = requests.find((item) => item.method === "DELETE"); expect(request?.url.pathname).toBe(`/omega/workspace/deployments/${ID}/source/github`);
    expect(request?.headers.get("idempotency-key")).toBeTruthy(); expect(run.out.join("\n")).toContain("live previews");
  });
  it("prints null for the empty 204 body in JSON mode", async () => {
    stub(); const run = capture(); expect(await deployCommand((await remote(["github", "disconnect"], ["--yes", "--json"])).args, run.io)).toBe(0);
    expect(JSON.parse(run.out[0]!)).toEqual({ result: null, idempotencyKey: expect.stringMatching(/^omega-github-/) });
  });
  it("renders preview rows, seven commit characters, missing URL and fork refusal", async () => {
    stub(); const run = capture(); expect(await deployCommand((await remote(["previews"])).args, run.io)).toBe(0);
    const text = run.out.join("\n"); for (const item of ["pr", "state", "url", "branch", "commit", "updated", "error", "https://preview.example.invalid", "abcdef0", "fork_not_built"]) expect(text).toContain(item);
    expect(text).not.toContain("abcdef0123456789"); expect(text).toMatch(/8\s+failed\s+-\s+fix-widget/);
  });
  it.each([false, true])("gets one preview, JSON=%s", async (json) => {
    const requests = stub(), run = capture(); expect(await deployCommand((await remote(["previews", "get", "7"], json ? ["--json"] : [])).args, run.io)).toBe(0);
    expect(requests.at(-1)?.url.pathname).toBe(`/omega/workspace/deployments/${ID}/previews/7`);
    if (json) expect(JSON.parse(run.out[0]!)).toEqual(preview); else expect(run.out.join("\n")).toContain("fix-widget");
  });
  it.each([undefined, { accepted: true, state: "torn_down" }])("removes a preview and accepts 202 with body %j", async (body) => {
    const requests = stub((request) => request.method === "DELETE" ? { status: 202, body } : undefined), run = capture();
    expect(await deployCommand((await remote(["previews", "rm", "7"], ["--yes", "--json"])).args, run.io)).toBe(0);
    expect(requests.at(-1)?.method).toBe("DELETE"); expect(requests.at(-1)?.url.pathname).toBe(`/omega/workspace/deployments/${ID}/previews/7`);
    expect(requests.at(-1)?.headers.get("idempotency-key")).toBeTruthy(); expect(JSON.parse(run.out[0]!)).toEqual(body === undefined ? { result: null, idempotencyKey: requests.at(-1)?.headers.get("idempotency-key") } : { ...body, idempotencyKey: requests.at(-1)?.headers.get("idempotency-key") });
  });
  it.each([[], ["--installation", "11"], ["--json"]].map((flags) => ({ flags })))("lists installations and repositories without --name: $flags", async ({ flags }) => {
    const requests = stub(), input = await remote(["github", "repos"]), run = capture();
    expect(await deployCommand(["github", "repos", "--control-plane", BASE, "--token-file", input.file, ...flags], run.io)).toBe(0);
    expect(requests.some((request) => route(request, "/workspace/deployments"))).toBe(false);
    expect(run.out.join("\n")).toContain("acme/widget"); expect(run.out.join("\n")).toContain("11");
  });
  it.each([
    { command: ["github", "connect", "acme"], flags: [] }, { command: ["github", "connect", "acme/a/b"], flags: [] },
    { command: ["github", "connect", "acme/widget"], flags: ["--path", "../app"] },
    { command: ["github", "connect", "acme/widget"], flags: ["--path", "/app"] },
    { command: ["github", "connect", "acme/widget"], flags: ["--path", "app\\lib"] },
    { command: ["github", "connect", "acme/widget"], flags: ["--path", "app/../lib"] },
    { command: ["github", "connect", "acme/widget"], flags: ["--installation", "0"] },
    { command: ["github", "repos"], flags: ["--installation", "1.5"] },
    { command: ["github", "repos"], flags: ["--installation", "9007199254740992"] },
    { command: ["github", "disconnect"], flags: [] }, { command: ["previews", "rm", "7"], flags: [] },
    { command: ["previews", "get", "0"], flags: [] }, { command: ["previews", "get", "1.2"], flags: [] },
    { command: ["previews", "get", "../7"], flags: [] }, { command: ["previews", "get", "9007199254740992"], flags: [] },
    { command: ["github", "status"], flags: ["--no-previews"] }, { command: ["github", "status"], flags: ["--yes=false"] },
    { command: ["github", "connect", "acme/widget", "extra"], flags: [] }
  ])("refuses invalid input before any request: $command $flags", async ({ command, flags }) => {
    const requests = stub(), run = capture(); expect(await deployCommand((await remote(command, flags)).args, run.io)).not.toBe(0);
    expect(requests).toHaveLength(0); expect(run.out).toEqual([]); expect(run.err.length).toBeGreaterThan(0);
    if (command.includes("disconnect") || command.includes("rm")) expect(run.err.join("\n")).toContain("--yes");
  });
  it("requires a deployment name before requests", async () => {
    const requests = stub(), input = await remote(["github", "status"]), run = capture();
    expect(await deployCommand(["github", "status", "--control-plane", BASE, "--token-file", input.file], run.io)).not.toBe(0);
    expect(requests).toHaveLength(0); expect(run.err.join("\n")).toContain("--name");
  });
  it.each(["github_app_not_installed", "installation_not_found", "repo_not_accessible", "branch_not_found", "path_not_found", "source_conflict", "webhook_signature_invalid", "preview_limit_reached", "fork_not_built", "build_failed", "deploy_failed", "github_rate_limited"])("prints %s and the server message verbatim, without retrying", async (code) => {
    const message = code === "source_conflict" ? "acme/widget trunk . is owned by deployment other-service" : "Fixture explanation";
    const body = { error: { code, message } }, requests = stub((request) => route(request, "/source/github") ? { body, status: code === "source_conflict" ? 409 : code === "github_rate_limited" ? 429 : 400 } : undefined), run = capture();
    expect(await deployCommand((await remote(["github", "status"], ["--json"])).args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain(code); expect(run.err.join("\n")).toContain(message);
    expect(JSON.parse(run.out[0]!)).toEqual(body); expect(requests.filter((request) => route(request, "/source/github"))).toHaveLength(1);
  });
  it("redacts credentials and terminal controls from server messages", async () => {
    const input = await remote(["github", "status"]); stub((request) => route(request, "/source/github") ? { status: 409, body: { error: { code: "source_conflict", message: `conflict ${input.token}\u001b[31m\n` } } } : undefined);
    const run = capture(); expect(await deployCommand(input.args, run.io)).toBe(1); expect(run.err.join("\n")).toContain("source_conflict");
    expect(run.err.join("\n")).not.toContain(input.token); expect(run.err.join("\n")).not.toContain("\u001b");
  });
  it("selects the mapped regional endpoint", async () => {
    const base = "http://127.0.0.1:43124/regional", requests = stub(() => undefined, base), input = await remote(["github", "status"]), run = capture({ OMEGA_DEPLOY_REGION_ENDPOINTS: JSON.stringify({ eu: base }) });
    expect(await deployCommand(["github", "status", "--region", "eu", "--token-file", input.file, "--name", "sample"], run.io)).toBe(0);
    expect(requests[0]?.url.href).toBe(`${base}/workspace/deployments?region=eu`); expect(requests[1]?.url.href).toBe(`${base}/workspace/deployments/${ID}/source/github`);
  });
  it("rejects unsafe deployment ids before transport", async () => {
    const transport = vi.fn(), client = new DeploymentClient({ baseUrl: BASE, token: randomUUID(), fetch: transport });
    await expect(client.github("source", { id: "../escape" })).rejects.toThrow(); expect(transport).not.toHaveBeenCalled();
  });
});

describe("omega deploy github and previews: Idempotency-Key", () => {
  const CHANGES = [
    { name: "connect", command: ["github", "connect", "acme/widget"], flags: ["--installation", "11"], method: "PUT", prefix: "omega-github-" },
    { name: "disconnect", command: ["github", "disconnect"], flags: ["--yes"], method: "DELETE", prefix: "omega-github-" },
    { name: "previews rm", command: ["previews", "rm", "7"], flags: ["--yes"], method: "DELETE", prefix: "omega-preview-" }
  ];
  const READS = [["github", "status"], ["github", "repos"], ["previews"], ["previews", "get", "7"]];
  const sent = (requests: Request[], method: string) => requests.find((request) => request.method === method);
  it.each(CHANGES)("$name makes, sends and prints a fresh key", async ({ command, flags, method, prefix }) => {
    const requests = stub(), run = capture();
    expect(await deployCommand((await remote(command, flags)).args, run.io)).toBe(0);
    const key = sent(requests, method)?.headers.get("idempotency-key");
    expect(key).toMatch(new RegExp(`^${prefix}[0-9a-f-]{36}$`));
    expect(run.out.join("\n")).toContain(`Idempotency-Key  ${key} (repeat with --idempotency-key to retry this same change)`);
  });
  it.each(CHANGES)("$name sends and reports a supplied key, text and --json", async ({ command, flags, method }) => {
    const requests = stub(), run = capture(), json = capture();
    expect(await deployCommand((await remote(command, [...flags, "--idempotency-key", "retry-key-0001"])).args, run.io)).toBe(0);
    expect(sent(requests, method)?.headers.get("idempotency-key")).toBe("retry-key-0001");
    expect(run.out.join("\n")).toContain("Idempotency-Key  retry-key-0001 (repeat with --idempotency-key");
    expect(await deployCommand((await remote(command, [...flags, "--idempotency-key=retry-key-0002", "--json"])).args, json.io)).toBe(0);
    expect(JSON.parse(json.out[0]!)).toMatchObject({ idempotencyKey: "retry-key-0002" });
  });
  it.each(CHANGES)("$name refuses a bad key with exit 2 before any request", async ({ command, flags }) => {
    for (const bad of [" edge", "edge ", "x".repeat(257), "caf\u00e9", "tab\there"]) {
      const requests = stub(), run = capture();
      expect(await deployCommand((await remote(command, [...flags, `--idempotency-key=${bad}`])).args, run.io)).toBe(2);
      expect(requests).toHaveLength(0); expect(run.out).toEqual([]); expect(run.err.join("\n")).toContain("--idempotency-key");
      vi.restoreAllMocks();
    }
  });
  it.each(READS)("%j refuses --idempotency-key with exit 2 before any request", async (...command) => {
    const requests = stub(), run = capture(), input = await remote(command, ["--idempotency-key", "retry-key-0003"]);
    const args = command[0] === "github" && command[1] === "repos" ? input.args.filter((arg) => arg !== "--name" && arg !== "sample") : input.args;
    expect(await deployCommand(args, run.io)).toBe(2);
    expect(requests).toHaveLength(0); expect(run.err.join("\n")).toContain("--idempotency-key");
  });
  it.each(CHANGES)("$name error after the request was sent carries the retry hint", async ({ command, flags, method }) => {
    for (const reply of [{ status: 429 }, { status: 503 }, "network"] as const) {
      const requests = stub((request) => { if (request.method !== method) return undefined; if (reply === "network") throw new TypeError("fetch failed"); return { ...reply, body: { error: { code: "busy", message: "Fixture explanation" } } }; }), run = capture();
      expect(await deployCommand((await remote(command, [...flags, "--idempotency-key", "retry-key-0004"])).args, run.io)).toBe(1);
      expect(requests.filter((request) => request.method === method)).toHaveLength(1);
      expect(run.err.join("\n")).toContain("--idempotency-key retry-key-0004");
      vi.restoreAllMocks();
    }
  });
  it.each(CHANGES)("$name refusal (409) keeps no retry hint", async ({ command, flags, method }) => {
    stub((request) => request.method === method ? { status: 409, body: { error: { code: "source_conflict", message: "Fixture explanation" } } } : undefined);
    const run = capture(); expect(await deployCommand((await remote(command, flags)).args, run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("--idempotency-key");
  });
  it("a refused change before any request carries no hint", async () => {
    stub(() => { throw new Error("Unexpected"); }); const run = capture();
    expect(await deployCommand((await remote(["github", "connect", "acme"], ["--idempotency-key", "retry-key-0005"])).args, run.io)).not.toBe(0);
    expect(run.err.join("\n")).not.toContain("retry-key-0005");
  });
  it("help shows the flag on connect, disconnect and previews rm", () => {
    const help = deployHelp().split("\n");
    for (const text of ["github connect <owner/repo>", "github disconnect", "previews rm <pr>"]) {
      expect(help.find((line) => line.includes(text))).toContain("[--idempotency-key <key>]");
    }
  });
});
