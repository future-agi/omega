import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeploymentControlPlane, DeploymentRevision, DeploymentRevisions, DeploymentSummary } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployRevisionsCommand } from "./deploy-revisions.js";

// A fake deployments client, or a fetch fixture: no control plane, Docker or network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-management-token";
const ID = "dep-0123456789abcdef";
// What --json prints (deploy-revisions.ts): the deployment id and name, the live revision and the revisions.
type PrintedRevisions = { deployment: { id: string; name: string }; liveRevision: number | null; revisions: DeploymentRevision[] };
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function remote(extra: readonly string[] = []): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-revisions-"));
  directories.push(dir);
  const file = path.join(dir, "token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  return ["revisions", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra];
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

function fake(overrides: Partial<DeploymentControlPlane>): DeploymentControlPlane {
  const unexpected = (method: string) => () => { throw new Error(`unexpected ${method} call`); };
  return {
    create: unexpected("create"), list: unexpected("list"), find: unexpected("find"), get: unexpected("get"), health: unexpected("health"),
    logs: unexpected("logs"), revisions: unexpected("revisions"), rollback: unexpected("rollback"), rotateToken: unexpected("rotateToken"),
    delete: unexpected("delete"), ...overrides
  };
}

function summary(overrides: Partial<DeploymentSummary> = {}): DeploymentSummary {
  return {
    id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null, liveRevision: 3,
    revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", ...overrides
  };
}

function revision(number: number, overrides: Partial<DeploymentRevision> = {}): DeploymentRevision {
  return {
    revision: number, status: "superseded", live: false, message: null, changeMessage: null, createdAt: `2026-11-0${number}T00:00:00.000Z`,
    liveAt: null, failedAt: null, bundle: null, ...overrides
  };
}

// Newest first, the order the client returns them in.
const HISTORY: DeploymentRevisions = {
  id: ID, name: "sample", liveRevision: 3, revisions: [
    revision(3, { status: "live", live: true, changeMessage: "add a tool", bundle: { sha256: "ab".repeat(32), files: 4 } }),
    revision(2, { status: "failed", message: "image build failed" }),
    revision(1)
  ]
};

describe("omega deploy revisions", () => {
  it("needs --name, and is documented in the deploy help", () => {
    expect(parseDeployArgs(["revisions", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"])).toMatchObject({ action: "revisions", name: "sample" });
    expect(() => parseDeployArgs(["revisions", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    expect(parseDeployArgs(["revisions", "--local-docker"])).toMatchObject({ action: "revisions", target: "local-docker" });
    expect(deployHelp()).toContain("omega deploy revisions --control-plane <url> --token-file <path> --name <name> [--json]");
  });

  it("prints the revisions newest first and marks the live one", async () => {
    const asked: string[] = [];
    const client = fake({ find: async (name) => summary({ name }), revisions: async (id) => { asked.push(id); return HISTORY; } });
    const run = capture();
    expect(await deployRevisionsCommand(parseDeployArgs(await remote()), run.io, createDeployOutputRedactor(), () => client)).toBe(0);
    expect(asked).toEqual([ID]);
    expect(run.out[0]).toBe("sample: 3 revisions, newest first; revision 3 is live (*).");
    expect(run.out[1]).toMatch(/^\s+\* r3\s+live\s+2026-11-03T00:00:00\.000Z\s+sha256 abababababab\s+add a tool$/);
    expect(run.out[2]).toMatch(/^\s+r2\s+failed\s+2026-11-02T00:00:00\.000Z\s+image build failed$/);
    expect(run.out[3]).toMatch(/^\s+r1\s+superseded\s+2026-11-01T00:00:00\.000Z$/);
    expect(run.out).toHaveLength(4);
    expect(run.err).toEqual([]);
  });

  it("says when no revision is live", async () => {
    const client = fake({ find: async () => summary(), revisions: async () => ({ ...HISTORY, liveRevision: null, revisions: [revision(1, { status: "failed" })] }) });
    const run = capture();
    await deployRevisionsCommand(parseDeployArgs(await remote()), run.io, createDeployOutputRedactor(), () => client);
    expect(run.out[0]).toBe("sample: 1 revision, newest first; no revision is live.");
  });

  it("prints one JSON object with --json, newest first", async () => {
    const client = fake({ find: async () => summary(), revisions: async () => HISTORY });
    const run = capture();
    expect(await deployRevisionsCommand(parseDeployArgs(await remote(["--json"])), run.io, createDeployOutputRedactor(), () => client)).toBe(0);
    const printed = JSON.parse(run.out.join("\n")) as PrintedRevisions;
    expect(printed).toMatchObject({ deployment: { id: ID, name: "sample" }, liveRevision: 3 });
    expect(printed.revisions.map((item) => [item.revision, item.live])).toEqual([[3, true], [2, false], [1, false]]);
  });

  it("keeps a multi-line change message whole in --json, and on one line in text", async () => {
    const changeMessage = "add a tool\n\twith a tab";
    const client = fake({ find: async () => summary(), revisions: async () => ({ ...HISTORY, revisions: [revision(1, { changeMessage })] }) });
    const asJson = capture();
    await deployRevisionsCommand(parseDeployArgs(await remote(["--json"])), asJson.io, createDeployOutputRedactor(), () => client);
    expect((JSON.parse(asJson.out.join("\n")) as PrintedRevisions).revisions[0]?.changeMessage).toBe(changeMessage);
    const text = capture();
    await deployRevisionsCommand(parseDeployArgs(await remote()), text.io, createDeployOutputRedactor(), () => client);
    expect(text.out[1]).toMatch(/add a toolwith a tab$/);
  });

  it("never prints the token, even when a revision message holds it", async () => {
    const client = fake({ find: async () => summary(), revisions: async () => ({ ...HISTORY, revisions: [revision(1, { message: `failed with ${TOKEN}` })] }) });
    for (const extra of [[], ["--json"]]) {
      const run = capture();
      await deployRevisionsCommand(parseDeployArgs(await remote(extra)), run.io, createDeployOutputRedactor(), () => client);
      expect(run.out.join("\n")).not.toContain(TOKEN);
      expect(run.out.join("\n")).toContain("[redacted]");
    }
  });

  it("reads the deployment's detail through deploy's own dispatch, with no change requested", async () => {
    const view = { id: ID, name: "sample", revision: 2, status: "live", url: null, studioUrl: null, message: null, liveRevision: 2 };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const answer = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
      if (url === `${BASE}/workspace/deployments` && init?.method === "GET") return answer({ deployments: [view] });
      if (url === `${BASE}/workspace/deployments/${ID}` && init?.method === "GET") return answer({ ...view, revisions: [{ revision: 2, status: "live" }, { revision: 1, status: "superseded" }] });
      throw new Error("Unexpected fixture request");
    });
    const run = capture();
    expect(await deployCommand(await remote(), run.io)).toBe(0);
    expect(run.out[0]).toBe("sample: 2 revisions, newest first; revision 2 is live (*).");
    expect(run.out[1]).toMatch(/^\s+\* r2\s+live\b/);
    expect(run.out[2]).toMatch(/^\s+r1\s+superseded\b/);
    expect(fetchSpy.mock.calls.every(([, init]) => init?.method === "GET" && new Headers(init.headers).get("idempotency-key") === null)).toBe(true);
  });
});
