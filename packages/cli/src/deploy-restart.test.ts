import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPLETION_SPEC } from "./completions-templates.js";
import { deployCommand, deployHelp, managementUsage, parseDeployArgs } from "./deploy-command.js";

// Loopback control-plane fetch fixture: no daemon, Docker, or external network. restartWorkspaceDeployment and
// redeployWorkspaceDeployment answer 202 with the deployment; both take the live revision as their fence and a durable
// Idempotency-Key on every call (hosted control-plane deployment policy contract).
const BASE = "http://127.0.0.1:43123/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const ID = "dep-0123456789abcdef";
const ENDPOINT = `${COLLECTION}/${ID}`;
const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"];
const VIEW = { id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null, liveRevision: 3, urlReach: null, urlNote: null };
const DETAIL = { ...VIEW, revisions: [{ revision: 3, status: "live" }, { revision: 2, status: "superseded" }, { revision: 1, status: "superseded" }] };
const ACCEPTED = { ...DETAIL, status: "deploying", operation: { seq: 5, action: "restart", revision: 3, by: "account-1", startedAt: "2026-11-18T00:00:00.000Z", status: "deploying", message: null } };

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

async function remote(verb: "restart" | "redeploy", extra: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-restart-"));
  directories.push(dir);
  const file = path.join(dir, "token"), token = `token-${randomUUID()}`;
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { token, file, args: [verb, "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra] };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

interface Request { readonly url: string; readonly init: RequestInit | undefined }

/** The list, detail and change routes; `change` answers the one POST, `detail` the reads after it. */
function stub(options: { change?: () => Response; detail?: readonly unknown[]; before?: unknown } = {}) {
  const requests: Request[] = [];
  let reads = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (new URL(url).origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    if (url === COLLECTION && init?.method === "GET") return json({ deployments: [VIEW] });
    if (url === ENDPOINT && init?.method === "GET") {
      const posted = requests.some((item) => item.init?.method === "POST");
      if (!posted) return json(options.before ?? DETAIL);
      const sequence = options.detail ?? [DETAIL];
      return json(sequence[Math.min(reads++, sequence.length - 1)]);
    }
    if ((url === `${ENDPOINT}/restart` || url === `${ENDPOINT}/redeploy`) && init?.method === "POST") return options.change?.() ?? json(ACCEPTED, 202);
    throw new Error("Unexpected fixture request");
  });
  return requests;
}

function posts(requests: readonly Request[]): Request[] {
  return requests.filter((item) => item.init?.method === "POST");
}

function key(request: Request | undefined): string | null {
  return new Headers(request?.init?.headers).get("idempotency-key");
}

describe("omega deploy restart|redeploy: arguments and help", () => {
  it("parses both verbs against a control plane, with --revision on redeploy only", () => {
    expect(parseDeployArgs(["restart", ...FLAGS, "--yes"])).toMatchObject({ action: "restart", yes: true, target: "control-plane", name: "sample" });
    expect(parseDeployArgs(["redeploy", ...FLAGS, "--yes"])).toMatchObject({ action: "redeploy", yes: true, target: "control-plane" });
    expect(parseDeployArgs(["redeploy", ...FLAGS, "--revision", "2"]).revision).toBe(2);
    for (const bad of ["0", "01", "1.5", "two", "-1"]) expect(() => parseDeployArgs(["redeploy", ...FLAGS, "--revision", bad])).toThrow("--revision");
    expect(() => parseDeployArgs(["restart", ...FLAGS, "--revision", "2"])).toThrow("omega deploy redeploy --revision");
    // restart --local-docker restarts the live container in place (W10); redeploy --local-docker serves a recorded revision again (L3; --yes is checked by the command, exit 2).
    expect(parseDeployArgs(["restart", "--local-docker", "--yes"])).toMatchObject({ action: "restart", target: "local-docker", yes: true });
    expect(parseDeployArgs(["redeploy", "--local-docker"])).toMatchObject({ action: "redeploy", target: "local-docker" });
    expect(() => parseDeployArgs(["redeploy", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    expect(() => parseDeployArgs(["restart", "2", ...FLAGS])).toThrow("Unknown omega deploy option");
  });

  it("takes --idempotency-key on restart and redeploy only, and checks it before any request", () => {
    expect(parseDeployArgs(["restart", ...FLAGS, "--idempotency-key", "retry-1"])).toMatchObject({ idempotencyKey: "retry-1" });
    expect(parseDeployArgs(["redeploy", ...FLAGS, "--idempotency-key=retry-2"])).toMatchObject({ idempotencyKey: "retry-2" });
    expect(() => parseDeployArgs(["restart", ...FLAGS, "--idempotency-key", "x".repeat(257)])).toThrow("--idempotency-key");
    expect(() => parseDeployArgs(["restart", ...FLAGS, "--idempotency-key", "has\u0007bell"])).toThrow("--idempotency-key");
    expect(() => parseDeployArgs(["rollback", "2", ...FLAGS, "--idempotency-key", "retry-1"])).toThrow("--idempotency-key is for omega deploy restart and redeploy");
  });

  it("allows --watch with both verbs, and still refuses it on other management verbs", () => {
    expect(parseDeployArgs(["restart", ...FLAGS, "--yes", "--watch"]).watch).toBe(true);
    expect(parseDeployArgs(["redeploy", ...FLAGS, "--yes", "--watch", "--json"])).toMatchObject({ watch: true, json: true });
    expect(() => parseDeployArgs(["rollback", "2", ...FLAGS, "--watch"])).toThrow("--watch supports a deploy only");
  });

  it("documents both verbs with --yes, --idempotency-key and --watch", () => {
    const help = deployHelp();
    expect(managementUsage("restart")).toBe("omega deploy restart --control-plane <url> --token-file <path> --name <name> --yes [--idempotency-key <key>] [--watch] [--json] [--region <name>]\n  omega deploy restart --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--timeout <seconds>] --yes [--json]");
    expect(managementUsage("redeploy")).toBe("omega deploy redeploy --control-plane <url> --token-file <path> --name <name> [--revision <n>] --yes [--idempotency-key <key>] [--watch] [--json] [--region <name>]\n  omega deploy redeploy --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--revision <n>] [--env-file <file>] [--secret NAME]... [--timeout <seconds>] --yes [--json]");
    expect(help).toContain(managementUsage("restart"));
    expect(help).toContain(managementUsage("redeploy"));
    expect(help).toContain("an earlier revision is a rollback");
    expect(help).toMatch(/--idempotency-key <key>\s+restart, redeploy:/);
    expect(help).toContain("restart|redeploy");
  });

  it("completes both verbs under omega deploy", () => {
    const deploy = COMPLETION_SPEC.commands.find((command) => command.name === "deploy");
    const names = (deploy?.subcommands ?? []).map((item) => item.name);
    expect(names).toEqual(expect.arrayContaining(["restart", "redeploy"]));
  });

  it.each(["restart", "redeploy"] as const)("%s exits 2 without --yes, before reading the token or sending anything", async (verb) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const run = capture();
    expect(await deployCommand([verb, "--control-plane", BASE, "--token-file", "/missing/token", "--name", "sample"], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("Repeat with --yes to confirm.");
    expect(run.err.join("\n")).not.toContain("Could not read --token-file");
    expect(run.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("omega deploy restart", () => {
  it("sends one POST with a fresh Idempotency-Key and the live revision as the fence, and reports it accepted", async () => {
    const requests = stub();
    const { args, file, token } = await remote("restart", ["--yes"]);
    const run = capture();
    expect(await deployCommand(args, run.io)).toBe(0);
    const sent = posts(requests);
    expect(sent.map((item) => item.url)).toEqual([`${ENDPOINT}/restart`]);
    expect(key(sent[0])).toMatch(/^omega-restart-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({ expectedRevision: 3 });
    expect(sent[0]?.init?.redirect).toBe("error");
    const text = run.out.join("\n");
    expect(text).toContain("Restart of sample accepted: revision 3 starts again in place, with no new revision.");
    expect(text).toContain(`Idempotency-Key  ${key(sent[0])}`);
    expect(text).toContain(`omega deploy status --control-plane '${BASE}' --token-file '${file}' --name 'sample'`);
    expect([...run.out, ...run.err].join("\n")).not.toContain(token);
    expect(run.err).toEqual([]);
  });

  it("sends a new key on each invocation, or the --idempotency-key given", async () => {
    const requests = stub();
    for (const extra of [["--yes"], ["--yes"], ["--yes", "--idempotency-key", "retry-restart-1"]]) {
      expect(await deployCommand((await remote("restart", extra)).args, capture().io)).toBe(0);
    }
    const keys = posts(requests).map(key);
    expect(keys).toHaveLength(3);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe("retry-restart-1");
  });

  it("prints one JSON object with --json, the key included", async () => {
    stub();
    const run = capture();
    expect(await deployCommand((await remote("restart", ["--yes", "--json", "--idempotency-key", "retry-json-1"])).args, run.io)).toBe(0);
    const printed = JSON.parse(run.out.join("\n")) as Record<string, unknown>;
    expect(printed.restart).toEqual({ revision: 3, idempotencyKey: "retry-json-1", completed: false });
    expect(printed.deployment).toMatchObject({ id: ID, status: "deploying", liveRevision: 3, operation: { action: "restart" } });
  });

  it("refuses before any change when nothing is live", async () => {
    const requests = stub({ before: { ...DETAIL, liveRevision: null, status: "failed" } });
    const run = capture();
    expect(await deployCommand((await remote("restart", ["--yes"])).args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("sample has no live revision to restart; deploy it again.");
    expect(posts(requests)).toEqual([]);
  });

  it("reports a refused restart once, as the typed error says, and never retries", async () => {
    const requests = stub({ change: () => json({ error: { code: "revision_conflict", message: "stale", detail: { liveRevision: 4 } } }, 409) });
    const run = capture();
    expect(await deployCommand((await remote("restart", ["--yes"])).args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("refused to restart the deployment (HTTP 409, revision_conflict): revision 4 is live now");
    expect(run.out).toEqual([]);
  });

  it("adds the token advice to a role refusal", async () => {
    const requests = stub({ change: () => json({ error: { code: "role_forbidden", message: "Only owners and admins can restart" } }, 403) });
    const run = capture();
    expect(await deployCommand((await remote("restart", ["--yes"])).args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("HTTP 403, role_forbidden");
    expect(run.err.join("\n")).toContain("Check --token-file or OMEGA_CONTROL_PLANE_TOKEN and workspace permissions.");
  });

  it("masks the bearer and any access token the answer carries", async () => {
    let token = "";
    stub({ change: () => json({ ...ACCEPTED, message: `restarting with ${token}`, accessToken: "issued-access-token-abcdef" }, 202) });
    const made = await remote("restart", ["--yes"]);
    token = made.token;
    const text = capture();
    expect(await deployCommand(made.args, text.io)).toBe(0);
    const asJson = capture();
    expect(await deployCommand([...made.args, "--json"], asJson.io)).toBe(0);
    for (const output of [text, asJson]) {
      const all = [...output.out, ...output.err].join("\n");
      expect(all).not.toContain(token);
      expect(all).not.toContain("issued-access-token-abcdef");
    }
  });

  it("--watch follows status after the one POST until the deployment is live again", async () => {
    const requests = stub({ detail: [{ ...ACCEPTED }, { ...DETAIL }] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = capture();
    const result = deployCommand((await remote("restart", ["--yes", "--watch"])).args, run.io);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toBe(0);
    expect(posts(requests)).toHaveLength(1);
    expect(run.out).toContain("sample: revision 3 deploying");
    expect(run.out.at(-1)).toBe("sample: revision 3 live");
  });

  it("--watch exits 1 when the deployment reads live but the restart itself failed (the old container kept serving)", async () => {
    const failed = { ...DETAIL, operation: { ...ACCEPTED.operation, status: "failed", message: "checks did not pass" } };
    const requests = stub({ detail: [failed] });
    const run = capture();
    expect(await deployCommand((await remote("restart", ["--yes", "--watch"])).args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("The restart of sample failed: checks did not pass; revision 3 is serving.");
  });

  it("--watch keeps reading while the restart operation is still in progress, and exits 0 once it is live", async () => {
    const inProgress = { ...DETAIL, operation: { ...ACCEPTED.operation, status: "deploying" } };
    const done = { ...DETAIL, operation: { ...ACCEPTED.operation, status: "live" } };
    stub({ detail: [inProgress, inProgress, inProgress, done] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = capture();
    const result = deployCommand((await remote("restart", ["--yes", "--watch"])).args, run.io);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe(0);
  });

  it("--watch exits 1 when the deployment reads live but the restart operation never finishes within the confirmation wait", async () => {
    const inProgress = { ...DETAIL, operation: { ...ACCEPTED.operation, status: "deploying" } };
    stub({ detail: [inProgress] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = capture();
    const result = deployCommand((await remote("restart", ["--yes", "--watch"])).args, run.io);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await result).toBe(1);
    expect(run.err.join("\n")).toContain("The restart of sample is not confirmed yet: its operation is still deploying");
  });

  it("--watch exits 1 when a redeploy's revision is not the live one yet", async () => {
    stub({ detail: [DETAIL] });
    const run = capture();
    expect(await deployCommand((await remote("redeploy", ["--yes", "--watch", "--revision", "2"])).args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("Revision 2 of sample is not live yet (revision 3 is)");
  });

  it("--watch --json prints one object per line: the accepted restart, then each status change", async () => {
    stub({ detail: [{ ...DETAIL, status: "failed" }] });
    const run = capture();
    expect(await deployCommand((await remote("restart", ["--yes", "--watch", "--json"])).args, run.io)).toBe(1);
    const lines = run.out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toHaveProperty("restart");
    expect(lines.at(-1)).toMatchObject({ deployment: { status: "failed" } });
  });
});

describe("omega deploy redeploy", () => {
  it("redeploys the live revision without --revision: one POST naming it, the fence and a fresh key", async () => {
    const requests = stub();
    const run = capture();
    expect(await deployCommand((await remote("redeploy", ["--yes"])).args, run.io)).toBe(0);
    const sent = posts(requests);
    expect(sent.map((item) => item.url)).toEqual([`${ENDPOINT}/redeploy`]);
    expect(key(sent[0])).toMatch(/^omega-redeploy-[0-9a-f-]{36}$/);
    expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({ revisionId: 3, expectedRevision: 3 });
    expect(run.out.join("\n")).toContain("Redeploy of sample accepted: revision 3 (the live one) starts again, as a restart.");
  });

  it("says plainly that an older --revision is a rollback, and sends it with the live fence", async () => {
    const requests = stub();
    const run = capture();
    expect(await deployCommand((await remote("redeploy", ["--yes", "--revision", "2", "--idempotency-key", "retry-redeploy-1"])).args, run.io)).toBe(0);
    const sent = posts(requests);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({ revisionId: 2, expectedRevision: 3 });
    expect(key(sent[0])).toBe("retry-redeploy-1");
    expect(run.out.join("\n")).toContain("Redeploy of sample accepted: revision 2 is not the live one (revision 3 is), so the control plane treats it as a rollback.");
  });

  it("prints the redeploy in --json", async () => {
    stub();
    const run = capture();
    expect(await deployCommand((await remote("redeploy", ["--yes", "--json", "--revision", "2"])).args, run.io)).toBe(0);
    const printed = JSON.parse(run.out.join("\n")) as { redeploy: Record<string, unknown> };
    expect(printed.redeploy).toMatchObject({ revision: 2, from: 3, rollback: true, completed: false });
    expect(printed.redeploy.idempotencyKey).toMatch(/^omega-redeploy-/);
  });

  it("refuses a revision the deployment does not have, before any change", async () => {
    const requests = stub();
    const run = capture();
    expect(await deployCommand((await remote("redeploy", ["--yes", "--revision", "9"])).args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("sample has no revision 9. List its revisions with omega deploy revisions.");
    expect(posts(requests)).toEqual([]);
  });

  it("leaves a revision missing from a full (50-item) listing to the control plane to judge", async () => {
    const full = { ...DETAIL, liveRevision: 60, revision: 60, revisions: Array.from({ length: 50 }, (_, index) => ({ revision: 60 - index, status: index === 0 ? "live" : "superseded" })) };
    const requests = stub({ before: full });
    expect(await deployCommand((await remote("redeploy", ["--yes", "--revision", "5"])).args, capture().io)).toBe(0);
    expect(JSON.parse(String(posts(requests)[0]?.init?.body))).toEqual({ revisionId: 5, expectedRevision: 60 });
  });

  it("reports a 404 refusal once", async () => {
    const requests = stub({ change: () => json({ error: { code: "not_found", message: "Unknown deployment or revision" } }, 404) });
    const run = capture();
    expect(await deployCommand((await remote("redeploy", ["--yes"])).args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("HTTP 404, not_found");
  });
});
