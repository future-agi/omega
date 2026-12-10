import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateFishCompletion, generateZshCompletion } from "./completions-templates.js";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// Loopback-only fetch fixture for the customer contract's rotateWorkspaceDeploymentGithubSecret:
// POST /workspace/deployments/{id}/source/github/webhook-secret with a required Idempotency-Key and an empty closed JSON
// body; 200 RotateWorkspaceDeploymentGithubSecretResponse { url, secret?, request_id?, receipt? }; a replay of a key
// answers without `secret` (replayOmits). Refusals: 400, 403 workspace_scope_denied / role_forbidden, 404 (unknown
// source), 409 deployment_busy / limit_reached, 413 bundle_too_large, 429, 503 github_rate_limited / egress_refused.
// No daemon or external network; the secret and URLs are synthetic.
const BASE = "http://127.0.0.1:43125/omega", ID = "dep-0123456789abcdef";
const ROUTE = `/workspace/deployments/${ID}/source/github/webhook-secret`;
const SECRET = "fixture-rotated-webhook-value-shown-once";
const HOOK = "https://cp.example/omega/hooks/github/dep-0123456789abcdef";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The shared refusal wording that is wrong for this route: each refusal must be said in the route's own words.
const SHARED_WORDING = /custom domains|no such deployment or revision|deployments are not available/i;
const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
async function remote(flags: readonly string[] = ["--yes"]) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-github-secret-")); directories.push(dir);
  const file = path.join(dir, "token"), token = `tok-${randomUUID()}`; await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { file, token, args: ["github", "rotate-secret", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...flags] };
}
type Request = { url: URL; method: string; headers: Headers; body: unknown };
type Reply = { body?: unknown; status?: number; headers?: Record<string, string>; error?: Error };
function stub(handle: (request: Request) => Reply | undefined = () => undefined) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const request = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
    requests.push(request);
    const route = url.pathname.substring(new URL(BASE).pathname.length), custom = route === ROUTE ? handle(request) : undefined;
    let reply: Reply;
    if (custom !== undefined) reply = custom;
    else if (route === "/workspace/deployments") reply = { body: { deployments: [{ id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1 }] } };
    else if (route === ROUTE && request.method === "POST") reply = { body: { url: HOOK, secret: SECRET, request_id: "req-7" } };
    else throw new Error(`Unexpected fixture route ${request.method} ${route}`);
    if (reply.error !== undefined) throw reply.error;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json", ...reply.headers } });
  });
  return requests;
}
const rotations = (requests: readonly Request[]) => requests.filter((request) => request.url.pathname.endsWith("/webhook-secret"));
const refusal = (status: number, code: string | undefined, headers: Record<string, string> = {}): Reply =>
  ({ status, headers, body: code === undefined ? { message: "refused" } : { code, message: `refused: ${code}`, error: { code, message: `refused: ${code}` } } });
const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

describe("omega deploy github rotate-secret: help, option sources and completions", () => {
  it("deploy help gives the synopsis with --name, --yes, --idempotency-key and --json, and says the old secret stops working", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy github rotate-secret --control-plane <url> --token-file <path> [--region <name>] --name <name> --yes [--idempotency-key <key>] [--json]");
    expect(help).toMatch(/rotate-secret[\s\S]*old secret stops working/);
    expect(help).toMatch(/rotate-secret[\s\S]*shown once/);
  });

  it("the full CLI reference in cli-main.ts lists the synopsis beside the other github verbs", () => {
    const source = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
    expect(source).toContain("  omega deploy github rotate-secret --control-plane <url> --token-file <path> --name <name> --yes [--idempotency-key <key>] [--json] [--region <name>]\n");
  });

  it("keeps ONE deploy --idempotency-key option-source row, and it names github rotate-secret", () => {
    const rows = OPTION_SOURCES.filter((row) => row.options.includes("--idempotency-key") && (row.families ?? []).includes("deploy"));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).toContain("github rotate-secret");
  });

  it("completes github under deploy, with a summary naming the secret rotation", () => {
    expect(generateFishCompletion()).toContain("complete -c omega -f -n '__fish_seen_subcommand_from deploy' -a github");
    expect(generateZshCompletion()).toMatch(/'github:[^']*rotate[^']*webhook secret[^']*'/);
  });
});

describe("omega deploy github rotate-secret: arguments (exit 2, nothing sent)", () => {
  it("without --yes exits 2 through the confirmation refusal, never reads the token and sends nothing", async () => {
    const requests = stub();
    for (const json of [false, true]) {
      const run = capture();
      const args = ["github", "rotate-secret", "--control-plane", BASE, "--token-file", "/fixed-fake-missing-token", "--name", "sample", ...(json ? ["--json"] : [])];
      expect(await deployCommand(args, run.io)).toBe(2);
      const text = run.err.join("\n");
      expect(text).toContain("--yes");
      expect(text).toMatch(/old secret stops working/i);
      expect(text).not.toMatch(/token-file/);
      expect(run.out).toEqual([]);
    }
    expect(requests).toHaveLength(0);
  });

  it.each([
    [["--yes", "--idempotency-key", " lead"]],
    [["--yes", "--idempotency-key", "trail "]],
    [["--yes", `--idempotency-key=${"k".repeat(257)}`]],
    [["--yes", "--idempotency-key", "café"]],
    [["--yes", "--idempotency-key", "tab\tkey"]],
    [["--yes", "--idempotency-key="]],
    [["--yes", "--idempotency-key"]],
    [["--yes", "--idempotency-key", "--json"]]
  ])("a malformed key %j exits 2 before any request or token read", async (flags) => {
    const requests = stub(), run = capture();
    const args = ["github", "rotate-secret", "--control-plane", BASE, "--token-file", "/fixed-fake-missing-token", "--name", "sample", ...flags];
    expect(await deployCommand(args, run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("--idempotency-key");
    expect(run.out).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it.each([
    [["--yes", "--branch", "main"]], [["--yes", "--yes"]], [["--yes=true"]], [["--yes", "--json=1"]], [["--yes", "extra"]],
    [["--yes", "--idempotency-key", "a", "--idempotency-key", "b"]], [["--yes", "--installation", "11"]]
  ])("refuses %j before any request (exit 2)", async (flags) => {
    const requests = stub(), input = await remote(flags), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(requests).toHaveLength(0);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toMatch(/rotate-secret|--yes|given more than once|takes no value/);
  });

  it("needs --name before any request (exit 2)", async () => {
    const requests = stub(), input = await remote(), run = capture();
    expect(await deployCommand(["github", "rotate-secret", "--control-plane", BASE, "--token-file", input.file, "--yes"], run.io)).toBe(2);
    expect(requests).toHaveLength(0);
    expect(run.err.join("\n")).toContain("--name");
  });
});

describe("omega deploy github rotate-secret: the rotation", () => {
  it("sends ONE POST with an empty JSON body and a fresh UUID Idempotency-Key, and prints the new secret once with what to do now", async () => {
    const requests = stub(), input = await remote(), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const posts = rotations(requests);
    expect(posts.map((request) => request.method)).toEqual(["POST"]);
    expect(posts[0]!.url.pathname).toBe(`/omega${ROUTE}`);
    expect(posts[0]!.body).toEqual({});
    expect(posts[0]!.headers.get("authorization")).toBe(`Bearer ${input.token}`);
    const key = posts[0]!.headers.get("idempotency-key");
    expect(key).toMatch(UUID);
    const text = run.out.join("\n");
    expect(occurrences(text, SECRET)).toBe(1);
    expect(run.out).toContain(`  ${SECRET}`);
    expect(text).toMatch(/Rotated the GitHub webhook secret for sample/);
    expect(text).toMatch(/old secret (has )?stopped working/i);
    expect(text).toMatch(/paste it into the repository's GitHub webhook settings now/i);
    expect(text).toMatch(/not shown again/i);
    expect(text).toContain(HOOK);
    expect(text).toContain(key!);
    expect(run.err).toEqual([]);
  });

  it("passes the caller's --idempotency-key through, the = form included when it starts with dashes", async () => {
    for (const [flags, sent] of [[["--yes", "--idempotency-key", "rotate-key-7"], "rotate-key-7"], [["--yes", "--idempotency-key=--retry-1"], "--retry-1"]] as const) {
      const requests = stub(), input = await remote(flags), run = capture();
      expect(await deployCommand(input.args, run.io)).toBe(0);
      expect(rotations(requests)).toHaveLength(1);
      expect(rotations(requests)[0]!.headers.get("idempotency-key")).toBe(sent);
      vi.restoreAllMocks();
    }
  });

  it("--json prints one object with the deployment, the URL, the new secret, created and the key", async () => {
    const requests = stub(), input = await remote(["--yes", "--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const key = rotations(requests)[0]!.headers.get("idempotency-key");
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0]!)).toEqual({
      deployment: { id: ID, name: "sample" }, url: HOOK, secret: SECRET, request_id: "req-7", created: true, replayed: false, idempotencyKey: key
    });
  });

  it("a replay (the answer omits the secret) says the key was used, the secret was shown when it first ran, and how to get a new one", async () => {
    const requests = stub(() => ({ body: { url: HOOK } })), input = await remote(["--yes", "--idempotency-key", "rotate-key-7"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(rotations(requests)).toHaveLength(1);
    const text = run.out.join("\n");
    expect(text).toMatch(/already used/i);
    expect(text).toMatch(/shown when (that|the) rotation first ran/i);
    expect(text).toMatch(/not shown again/i);
    expect(text).toMatch(/rotate again with a new key/i);
    expect(text).not.toContain("fixture-rotated-webhook");
    expect(text).not.toMatch(/Rotated the GitHub webhook secret/);
  });

  it("a replay with --json has no secret field and says replayed", async () => {
    stub(() => ({ body: { url: HOOK } })); const input = await remote(["--yes", "--json", "--idempotency-key", "rotate-key-7"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const printed = JSON.parse(run.out[0]!) as Record<string, unknown>;
    expect(printed).toEqual({ deployment: { id: ID, name: "sample" }, url: HOOK, created: false, replayed: true, idempotencyKey: "rotate-key-7" });
    expect(Object.hasOwn(printed, "secret")).toBe(false);
  });

  it("masks the bearer token the control plane echoes, in text and JSON, and never masks the new secret", async () => {
    let token = "";
    stub(() => ({ body: { url: `${HOOK}?t=${token}`, secret: SECRET } }));
    for (const json of [false, true]) {
      const input = await remote(json ? ["--yes", "--json"] : ["--yes"]), run = capture(); token = input.token;
      expect(await deployCommand(input.args, run.io)).toBe(0);
      const printed = [...run.out, ...run.err].join("\n");
      expect(printed).not.toContain(input.token);
      expect(printed).toContain("[redacted]");
      expect(occurrences(printed, SECRET)).toBe(1);
      if (json) expect((JSON.parse(run.out[0]!) as { secret: unknown }).secret).toBe(SECRET);
    }
  });
});

describe("omega deploy github rotate-secret: refusals (exit 1, one POST, a next step)", () => {
  it.each([
    [400, undefined, /GitHub source[\s\S]*omega deploy github status/],
    [403, "role_forbidden", /owners and admins/i],
    [403, "workspace_scope_denied", /current member of (the|this) workspace/i],
    [404, undefined, /no GitHub source connected[\s\S]*omega deploy github connect/i],
    [404, "not_found", /no GitHub source connected[\s\S]*omega deploy github connect/i],
    [409, "deployment_busy", /another GitHub source change[\s\S]*try again/i],
    [409, "limit_reached", /1000[\s\S]*rotations/i],
    [413, "bundle_too_large", /too large[\s\S]*nothing was rotated/i],
    [429, "rate_limited", /try again in 30 s/i],
    [503, "github_rate_limited", /GitHub rate-limited[\s\S]*try again in 30 s/i],
    [503, "egress_refused", /could not reach GitHub/i]
  ] as const)("%i %s exits 1 with its own line", async (status, code, pattern) => {
    const requests = stub(() => refusal(status, code, status === 429 || status === 503 ? { "retry-after": "30" } : {}));
    const input = await remote(["--yes", "--idempotency-key", "rotate-key-7"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(rotations(requests)).toHaveLength(1);
    const text = run.err.join("\n");
    expect(text).toMatch(pattern);
    expect(text).not.toMatch(SHARED_WORDING);
    if (code !== undefined) expect(text).toContain(code);
    expect(text).not.toContain(input.token);
    expect(run.out).toEqual([]);
  });

  it.each([
    ["a network error", { error: new TypeError("socket hang up") }],
    ["a 500", { status: 500, body: { message: "boom" } }],
    ["an answer that does not match the contract", { body: { url: HOOK, secret: "" } }]
  ] as const)("%s is not retried and prints the key that tells whether it rotated", async (_label, reply) => {
    const requests = stub(() => reply), input = await remote(), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    const posts = rotations(requests);
    expect(posts).toHaveLength(1);
    const key = posts[0]!.headers.get("idempotency-key")!;
    const text = run.err.join("\n");
    expect(text).toContain(`--idempotency-key ${key}`);
    expect(text).toMatch(/new key/i);
    expect(text).not.toContain(SECRET);
  });

  it("shows a rotated secret even when the answer carries a field the contract does not name (the old secret is already dead)", async () => {
    const requests = stub(() => ({ body: { url: HOOK, secret: SECRET, schemaVersion: "omega-workspace-deployments/v1" } })), input = await remote(), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(rotations(requests)).toHaveLength(1);
    expect(run.out.filter((line) => line.includes(SECRET))).toHaveLength(1);
  });

  it("shows a secret holding a control character once as a JSON string, never raw", async () => {
    const odd = "fixture-secret\u001b[31m-tail";
    stub(() => ({ body: { url: HOOK, secret: odd } }));
    const input = await remote(), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).toContain(JSON.stringify(odd));
    expect(text).not.toContain("\u001b");
    expect(text).toMatch(/as a JSON string/);
  });
});
