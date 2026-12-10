import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";

// `omega deploy events`: a deployment's audit trail (listWorkspaceDeploymentEvents, single page) from a loopback
// control-plane fetch fixture. No daemon, Docker or external network; every value is synthetic.
const BASE = "http://127.0.0.1:43123/omega";
const ID = "dep-0123456789abcdef";
const HASH = "a".repeat(64), PREVIOUS = "b".repeat(64), BUNDLE = "c".repeat(64);
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function auditEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `${ID}:2`, seq: 2, at: "2026-11-18T10:05:00Z", recordedAt: "2026-11-18T10:05:01Z", actor: "user_123",
    actorDisplayName: "Ada", action: "deployment.revision_live", outcome: "succeeded", operation: "deploy",
    revision: 2, previousRevision: 1, bundleSha256: BUNDLE, requestId: "omega-deploy-key-2", operationId: null,
    message: "second revision", previousHash: PREVIOUS, hash: HASH,
    changes: { env: { added: ["FEATURE_FLAG"], removed: [], replaced: ["LOG_LEVEL"] }, secretRefs: null, size: { from: "small", to: "medium" } },
    ...overrides
  };
}
function firstEvent(): Record<string, unknown> {
  return auditEvent({ id: `${ID}:1`, seq: 1, at: "2026-11-18T10:00:00Z", recordedAt: "2026-11-18T10:00:00Z", actorDisplayName: null,
    action: "deployment.created", operation: "create", revision: 1, previousRevision: null, previousHash: null, hash: PREVIOUS, changes: null, message: null });
}
function page(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "omega-workspace-deployments/v1", deploymentId: ID, name: "sample", deleted: null,
    events: [firstEvent(), auditEvent()],
    integrity: { count: 2, headHash: HASH, verified: true, firstBreak: null, matchesTombstone: null },
    ...overrides
  };
}
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function remote(extra: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-events-"));
  directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { token, file, args: ["events", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra] };
}
function stub(answer: unknown = page(), status = 200) {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const reply = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { "content-type": "application/json" } });
    if (url.pathname === "/omega/workspace/deployments") return reply({ deployments: [
      { id: ID, name: "sample", revision: 2, status: "live", url: null, studioUrl: null, message: null, liveRevision: 2 }
    ] });
    if (url.pathname === `/omega/workspace/deployments/${ID}/events`) return reply(answer, status);
    throw new Error("Unexpected fixture path");
  });
  return requests;
}

describe("omega deploy events", () => {
  it("documents the action and --limit, and requires a name and a remote target", () => {
    expect(deployHelp()).toContain("omega deploy events --control-plane <url> --token-file <path> (--name <name> | --id <dep-id>) [--limit <n>] [--json] [--region <name>]");
    expect(deployHelp()).toContain("--limit <n>");
    // The --json shape as printed: the deployment beside the page.
    expect(deployHelp()).toContain("--json prints {deployment, ...page}: the masked page (schemaVersion, deleted, events, integrity)");
    expect(() => parseDeployArgs(["events", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    // Replaced (it pinned "events is refused with --local-docker"): the local record has events now, so --local-docker is a target; --id stays control-plane only.
    expect(parseDeployArgs(["events", "--local-docker"])).toMatchObject({ action: "events", target: "local-docker" });
    expect(() => parseDeployArgs(["events", "--local-docker", "--id", "dep-0123456789abcdef"])).toThrow("--id is for omega deploy events with --control-plane");
    expect(() => parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/fixed/token", "--limit", "5"])).toThrow("--limit is for omega deploy events");
    expect(parseDeployArgs(["events", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--limit", "3"]).limit).toBe(3);
  });

  it("resolves the name, then sends one authenticated GET to the events route without a query or Idempotency-Key", async () => {
    const requests = stub(), run = capture(), input = await remote(["--limit", "1"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url.pathname).toBe("/omega/workspace/deployments");
    expect(requests[1]!.url.pathname).toBe(`/omega/workspace/deployments/${ID}/events`);
    expect(requests[1]!.url.search).toBe("");
    for (const request of requests) {
      expect(request.init?.method).toBe("GET");
      expect(new Headers(request.init?.headers).get("idempotency-key")).toBeNull();
      expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${input.token}`);
    }
    expect(run.err).toEqual([]);
  });

  it("prints a table of time, actor, action, revision, outcome and a short summary, oldest first", async () => {
    stub(); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[0]).toBe("sample: 2 events, oldest first.");
    expect(run.out[1]).toBe("Audit chain: verified (2 events, head aaaaaaaaaaaa).");
    expect(run.out[2]).toMatch(/^\s+time \(UTC\)\s+actor\s+action\s+revision\s+outcome\s+summary$/);
    expect(run.out[3]).toMatch(/^\s+2026-11-18T10:00\s+user_123\s+deployment\.created\s+r1\s+succeeded\s*$/);
    expect(run.out[4]).toMatch(/^\s+2026-11-18T10:05\s+Ada\s+deployment\.revision_live\s+r1->r2\s+succeeded\s+second revision; env \+1 -0 ~1; size small->medium$/);
    expect(run.out).toHaveLength(5);
  });

  it("--limit shows only the newest events, in the table and in --json", async () => {
    stub(); const text = capture();
    expect(await deployCommand((await remote(["--limit", "1"])).args, text.io)).toBe(0);
    expect(text.out[0]).toBe("sample: 2 events, oldest first; showing the newest 1.");
    expect(text.out.filter((line) => line.includes("deployment.created"))).toEqual([]);
    expect(text.out.some((line) => line.includes("deployment.revision_live"))).toBe(true);
    stub(); const json = capture();
    expect(await deployCommand((await remote(["--limit", "1", "--json"])).args, json.io)).toBe(0);
    const printed = JSON.parse(json.out.join("\n")) as { events: { seq: number }[]; integrity: { count: number } };
    expect(printed.events.map((item) => item.seq)).toEqual([2]);
    expect(printed.integrity.count).toBe(2);
  });

  it("--json prints the masked page: contract fields only, the token never", async () => {
    const input = await remote(["--json"]);
    const leaky = page({ extra: input.token, events: [firstEvent(), auditEvent({ message: `token ${input.token}`, [input.token]: true })] });
    stub(leaky); const run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect([...run.out, ...run.err].some((line) => line.includes(input.token))).toBe(false);
    const printed = JSON.parse(run.out.join("\n")) as Record<string, unknown>;
    expect(Object.keys(printed).sort()).toEqual(["deleted", "deployment", "events", "integrity", "schemaVersion"]);
    const events = printed.events as Record<string, unknown>[];
    expect(events).toHaveLength(2);
    expect(events[1]!.message).toContain("token ");
    expect(Object.keys(events[1]!)).not.toContain(input.token);
  });

  it("cuts long free text for display and strips terminal controls", async () => {
    const long = `${"x".repeat(300)}\u001b[31mred`;
    stub(page({ events: [auditEvent({ message: long, actorDisplayName: `${"y".repeat(70)}\u001b[2J` })] })); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    const row = run.out.find((line) => line.includes("deployment.revision_live"))!;
    expect(row).toContain("…");
    expect(row).not.toContain("x".repeat(100));
    expect(row).not.toContain("y".repeat(40));
    expect(run.out.join("\n")).not.toContain("\u001b");
  });

  it("says when the chain is not verified and when the deployment was deleted", async () => {
    stub(page({
      name: null, deleted: { at: "2026-11-18T12:00:00Z", by: "user_9", operationId: "del-0123456789abcdef", quarantined: false },
      integrity: { count: 2, headHash: HASH, verified: false, firstBreak: { seq: 2, reason: "hash mismatch" }, matchesTombstone: false }
    })); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).toContain("Audit chain: NOT verified: first break at seq 2 (hash mismatch).");
    expect(text).toContain("Deleted 2026-11-18T12:00 UTC by user_9 (del-0123456789abcdef).");
    expect(text).toContain("no longer matches its delete tombstone");
  });

  it("--id reads a deleted deployment's events directly, without the name lookup", async () => {
    const requests = stub(page({ name: null, deleted: { at: "2026-11-18T12:00:00Z", by: "user_9", operationId: "del-0123456789abcdef", quarantined: true } }));
    const run = capture(), input = await remote();
    const args = input.args.filter((arg) => arg !== "--name" && arg !== "sample");
    expect(await deployCommand([...args, "--id", ID], run.io)).toBe(0);
    expect(requests.map((request) => request.url.pathname)).toEqual([`/omega/workspace/deployments/${ID}/events`]);
    expect(run.out[0]).toBe(`${ID}: 2 events, oldest first.`);
    expect(run.out.join("\n")).toContain("Deleted 2026-11-18T12:00 UTC by user_9 (del-0123456789abcdef), quarantined.");
  });

  it.each([["--id", "sample"], ["--id", "dep-0123"], ["--id", "DEP-0123456789ABCDEF"]].map((extra) => ({ extra })))("refuses $extra before any request", async ({ extra }) => {
    const requests = stub(), run = capture(), input = await remote();
    expect(await deployCommand([...input.args.filter((arg) => arg !== "--name" && arg !== "sample"), ...extra], run.io)).toBe(2);
    expect(requests).toHaveLength(0); expect(run.err.join("\n")).toContain("--id");
  });

  it("refuses --id with --name, and --id on another action", () => {
    expect(() => parseDeployArgs(["events", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--id", ID])).toThrow("--name or --id, not both");
    expect(() => parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/fixed/token", "--id", ID])).toThrow("--id is for omega deploy events");
  });

  it("shows times in UTC whatever offset or case the control plane used, and accepts empty optional text", async () => {
    stub(page({ name: "", events: [firstEvent(), auditEvent({ at: "2026-11-18t15:35:00+05:30", actor: "", actorDisplayName: "", requestId: "" })] })); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out.find((line) => line.includes("deployment.revision_live"))).toMatch(/^\s+2026-11-18T10:05\s/);
  });

  it("says when there are no events", async () => {
    stub(page({ events: [], integrity: { count: 0, headHash: null, verified: true, firstBreak: null, matchesTombstone: null } })); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[0]).toBe("sample: 0 events, oldest first.");
    expect(run.out).toContain("No audit events.");
  });

  it.each([
    ["a missing required field", () => { const item = auditEvent(); delete item.actor; return page({ events: [item] }); }],
    ["a missing nullable field", () => { const item = auditEvent(); delete item.revision; return page({ events: [item] }); }],
    ["events that are not a list", () => page({ events: "none" })],
    ["another deployment's id", () => page({ deploymentId: "dep-ffffffffffffffff" })],
    ["no integrity block", () => { const body = page(); delete body.integrity; return body; }]
  ] as const)("exits 1 with an invalid response for %s", async (_label, body) => {
    stub(body()); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("invalid response");
  });

  it.each([["0"], ["-1"], ["1.5"], ["ten"], ["9007199254740992"]].map(([value]) => ({ value })))("refuses --limit $value before any request", async ({ value }) => {
    const requests = stub(), run = capture();
    expect(await deployCommand((await remote(["--limit", value!])).args, run.io)).toBe(2);
    expect(requests).toHaveLength(0); expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("--limit");
  });

  it.each([404, 503])("renders HTTP %s once, without response credentials or controls", async (status) => {
    const input = await remote();
    const requests = stub({ error: { code: status === 404 ? "not_found" : "unavailable", message: `bad ${input.token}\u001b[31m\n` } }, status);
    const run = capture(); expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(requests).toHaveLength(2);
    expect(run.out).toEqual([]); expect(run.err.join("\n")).toContain(String(status));
    expect(run.err.join("\n")).not.toContain(input.token); expect(run.err.join("\n")).not.toContain("\u001b");
  });
});
