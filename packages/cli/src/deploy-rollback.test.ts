import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DeploymentClientError, type DeploymentControlPlane, type DeploymentDetail, type DeploymentRevision, type DeploymentRollbackOptions,
  type DeploymentSummary
} from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployRollbackCommand } from "./deploy-rollback.js";

// A fake deployments client, or a fetch fixture: no control plane, Docker or network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-management-token";
const ID = "dep-0123456789abcdef";
const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"];
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function remote(extra: readonly string[]): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-rollback-"));
  directories.push(dir);
  const file = path.join(dir, "token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  return ["rollback", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra];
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
  return { revision: number, status: "superseded", live: false, message: null, changeMessage: null, createdAt: null, liveAt: null, failedAt: null, bundle: null, ...overrides };
}

function detail(overrides: Partial<DeploymentDetail> = {}): DeploymentDetail {
  // Newest first, the order the client returns them in.
  return { ...summary(), revisions: [revision(3, { status: "live", live: true }), revision(2), revision(1)], operation: null, ...overrides };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("omega deploy rollback: arguments", () => {
  it("takes the revision to serve again, as its one positional argument", () => {
    expect(parseDeployArgs(["rollback", "2", ...FLAGS, "--yes"])).toMatchObject({ action: "rollback", revision: 2, yes: true, target: "control-plane" });
    expect(parseDeployArgs(["rollback", ...FLAGS, "12"]).revision).toBe(12);
    expect(() => parseDeployArgs(["rollback", ...FLAGS])).toThrow("needs the revision to serve again");
    for (const bad of ["0", "01", "1.5", "two"]) expect(() => parseDeployArgs(["rollback", bad, ...FLAGS])).toThrow("takes a revision number");
    expect(() => parseDeployArgs(["rollback", "2", "3", ...FLAGS])).toThrow("takes one revision");
    expect(() => parseDeployArgs(["status", "2", ...FLAGS])).toThrow("Unknown omega deploy option");
    // With --local-docker, rollback serves a recorded local revision again (deploy-local-rollback.test.ts).
    expect(parseDeployArgs(["rollback", "2", "--local-docker"])).toMatchObject({ action: "rollback", revision: 2, target: "local-docker" });
    expect(parseDeployArgs(["rotate-token", "--local-docker", "--name", "sample"])).toMatchObject({ action: "rotate-token", target: "local-docker" });
    expect(() => parseDeployArgs(["rollback", "2", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
  });

  it("is documented in the deploy help with its --yes", () => {
    expect(deployHelp()).toContain("omega deploy rollback <revision> --control-plane <url> --token-file <path> --name <name> --yes [--json]");
  });

  it("asks for --yes before reading the token or making a request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const run = capture();
    expect(await deployCommand(["rollback", "2", "--control-plane", BASE, "--token-file", "/missing/token", "--name", "sample"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("Repeat with --yes to confirm.");
    expect(run.err.join("\n")).not.toContain("Could not read --token-file");
    expect(run.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("omega deploy rollback: the change", () => {
  it("fences the rollback with the revision live when it ran, and reports it accepted while it switches", async () => {
    const calls: [string, number, DeploymentRollbackOptions][] = [];
    const client = fake({
      find: async () => summary(),
      get: async () => detail(),
      rollback: async (id, target, options) => {
        calls.push([id, target, options]);
        return detail({ status: "deploying", operation: { action: "rollback", revision: 2, status: "deploying", message: null, startedAt: null, endedAt: null } });
      }
    });
    const run = capture();
    const args = await remote(["2", "--yes"]);
    expect(await deployRollbackCommand(parseDeployArgs(args), run.io, createDeployOutputRedactor(), () => client)).toBe(0);
    expect(calls).toEqual([[ID, 2, { expectLive: 3, idempotencyKey: expect.stringMatching(/^omega-rollback-[0-9a-f-]{36}$/) }]]);
    const text = run.out.join("\n");
    expect(text).toContain("Rollback of sample to revision 2 accepted (revision 3 was live)");
    expect(text).toContain(`omega deploy status --control-plane '${BASE}' --token-file '${args[4]}' --name 'sample'`);
    expect(run.err).toEqual([]);
  });

  it("says when the rollback completed, and prints one JSON object with --json", async () => {
    const client = fake({ find: async () => summary(), get: async () => detail(), rollback: async () => detail({ status: "live", liveRevision: 2 }) });
    const text = capture();
    expect(await deployRollbackCommand(parseDeployArgs(await remote(["2", "--yes"])), text.io, createDeployOutputRedactor(), () => client)).toBe(0);
    expect(text.out).toEqual(["Rolled back sample: revision 2 is live (revision 3 was)."]);
    const asJson = capture();
    expect(await deployRollbackCommand(parseDeployArgs(await remote(["2", "--yes", "--json"])), asJson.io, createDeployOutputRedactor(), () => client)).toBe(0);
    const printed = JSON.parse(asJson.out.join("\n")) as { deployment: { id: string; liveRevision: number }; rollback: unknown };
    expect(printed.rollback).toEqual({ from: 3, to: 2, completed: true });
    expect(printed.deployment).toMatchObject({ id: ID, liveRevision: 2 });
  });

  it.each([
    ["nothing is live", null, 2, "has no live revision to roll back from"],
    ["the revision is already live", 3, 3, "is already live"],
    ["the deployment has no such revision", 3, 9, "has no revision 9"]
  ] as const)("refuses before any change when %s", async (_case, live, target, message) => {
    let changed = false;
    const client = fake({
      find: async () => summary(),
      get: async () => detail({ liveRevision: live }),
      rollback: async () => { changed = true; return detail(); }
    });
    await expect(deployRollbackCommand(parseDeployArgs(await remote([String(target), "--yes"])), capture().io, createDeployOutputRedactor(), () => client))
      .rejects.toThrow(message);
    expect(changed).toBe(false);
  });

  it.each(["failed", "queued", "building", "deploying"] as const)("refuses a %s target before any change: it never served", async (status) => {
    let changed = false;
    const client = fake({
      find: async () => summary(),
      get: async () => detail({ revisions: [revision(3, { status: "live", live: true }), revision(2, { status }), revision(1)] }),
      rollback: async () => { changed = true; return detail(); }
    });
    await expect(deployRollbackCommand(parseDeployArgs(await remote(["2", "--yes"])), capture().io, createDeployOutputRedactor(), () => client))
      .rejects.toThrow(`Revision 2 of sample never served (it is ${status}); only a revision that went live before can be rolled back to.`);
    expect(changed).toBe(false);
  });

  it("leaves a revision status this CLI does not know to the control plane to judge", async () => {
    let target = 0;
    const client = fake({
      find: async () => summary(),
      get: async () => detail({ revisions: [revision(3, { status: "live", live: true }), revision(2, { status: "unknown" })] }),
      rollback: async (_id, revisionNumber) => { target = revisionNumber; return detail({ status: "deploying" }); }
    });
    expect(await deployRollbackCommand(parseDeployArgs(await remote(["2", "--yes"])), capture().io, createDeployOutputRedactor(), () => client)).toBe(0);
    expect(target).toBe(2);
  });

  it("passes the control plane's fence refusal on as it is: a typed conflict naming the live revision", async () => {
    const refusal = new DeploymentClientError(
      "The control plane refused to roll back (HTTP 409, revision_conflict): revision 4 is live now; read the deployment again and decide again.",
      { code: "conflict", httpStatus: 409, serverCode: "revision_conflict", liveRevision: 4 }
    );
    const client = fake({ find: async () => summary(), get: async () => detail(), rollback: async () => { throw refusal; } });
    await expect(deployRollbackCommand(parseDeployArgs(await remote(["2", "--yes"])), capture().io, createDeployOutputRedactor(), () => client)).rejects.toBe(refusal);
  });

  it("sends a fresh Idempotency-Key and the live revision as the fence, through deploy's own dispatch", async () => {
    const view = { id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3 };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === `${BASE}/workspace/deployments` && init?.method === "GET") return json({ deployments: [view] });
      if (url === `${BASE}/workspace/deployments/${ID}` && init?.method === "GET") return json({ ...view, revisions: [{ revision: 3, status: "live" }, { revision: 2, status: "superseded" }] });
      if (url === `${BASE}/workspace/deployments/${ID}/revisions/2/rollback` && init?.method === "POST") return json({ ...view, status: "deploying" }, 202);
      throw new Error("Unexpected fixture request");
    });
    const run = capture();
    expect(await deployCommand(await remote(["2", "--yes", "--json"]), run.io)).toBe(0);
    const post = fetchSpy.mock.calls.find(([, init]) => init?.method === "POST");
    expect(new Headers(post?.[1]?.headers).get("idempotency-key")).toMatch(/^omega-rollback-[0-9a-f-]{36}$/);
    // --json names the key that was sent, at the top level.
    expect((JSON.parse(run.out.join("\n")) as { idempotencyKey?: unknown }).idempotencyKey).toBe(new Headers(post?.[1]?.headers).get("idempotency-key"));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ expectedRevision: 3 });
    expect(post?.[1]?.redirect).toBe("error");
    expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
  });
});
