import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeploymentClientOptions, DeploymentControlPlane, DeploymentSummary } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployListCommand } from "./deploy-list.js";

// A fake deployments client, or a fetch fixture: no control plane, Docker or network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-management-token";
const ID = "dep-0123456789abcdef";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function remote(action: string, extra: readonly string[] = []): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-list-"));
  directories.push(dir);
  const file = path.join(dir, "token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  return [action, "--control-plane", BASE, "--token-file", file, "--project", dir, ...extra];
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

function connector(client: DeploymentControlPlane) {
  const seen: DeploymentClientOptions[] = [];
  return { seen, connect: (options: DeploymentClientOptions) => { seen.push(options); return client; } };
}

function summary(overrides: Partial<DeploymentSummary> = {}): DeploymentSummary {
  return {
    id: ID, name: "sample", revision: 3, status: "live", url: "https://served.example", studioUrl: null, message: null, liveRevision: 3,
    revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", ...overrides
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("omega deploy list: arguments", () => {
  it("takes the remote management flags; --name is optional", () => {
    expect(parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/fixed/token", "--json"]))
      .toMatchObject({ action: "list", target: "control-plane", controlPlane: BASE, json: true });
    expect(parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"]).name).toBe("sample");
  });

  it("refuses a missing or local target, a bad --name, a URL with credentials; the Future AGI platform host is accepted", () => {
    expect(() => parseDeployArgs(["list"])).toThrow("--control-plane <url> --token-file <path>");
    expect(parseDeployArgs(["list", "--local-docker"])).toMatchObject({ action: "list", target: "local-docker" });
    expect(() => parseDeployArgs(["list", "--local-docker", "--control-plane", BASE, "--token-file", "/t"])).toThrow("Choose one target");
    expect(() => parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/t", "--name", "Not A Name"])).toThrow("--name <name>");
    expect(() => parseDeployArgs(["list", "--control-plane", "https://user:pw@cp.example", "--token-file", "/t"])).toThrow("without credentials");
    expect(() => parseDeployArgs(["list", "--control-plane", "https://app.futureagi.com", "--token-file", "/t"], process.cwd(), { OMEGA_PLATFORM_FA_URL: "https://app.futureagi.com" })).not.toThrow();
  });

  it("is documented in the deploy help, and `list -h` prints that help", async () => {
    expect(deployHelp()).toContain("omega deploy list --control-plane <url> --token-file <path> [--name <name>] [--json]");
    const run = capture();
    expect(await deployCommand(["list", "-h"], run.io)).toBe(0);
    expect(run.out).toEqual([deployHelp()]);
  });
});

describe("omega deploy list: output", () => {
  it("lists every deployment through the typed client: name, revision, status, live revision and URL", async () => {
    const { seen, connect } = connector(fake({
      list: async () => [summary(), summary({ id: "dep-1111111111111111", name: "other", revision: 1, status: "failed", url: null, liveRevision: null })]
    }));
    const run = capture();
    expect(await deployListCommand(parseDeployArgs(await remote("list")), run.io, createDeployOutputRedactor(), connect)).toBe(0);
    expect(seen).toEqual([{ baseUrl: BASE, token: TOKEN, timeoutMs: 30_000 }]);
    const text = run.out.join("\n");
    expect(run.out[0]).toBe("2 deployments:");
    expect(text).toMatch(/sample\s+revision 3 live, live revision 3\s+https:\/\/served\.example/);
    expect(text).toMatch(/other\s+revision 1 failed, live revision none\s+\(the control plane gave none\)/);
    expect(run.err).toEqual([]);
  });

  it("prints one JSON object with --json, honours --timeout, and keeps only the --name it was given", async () => {
    const { seen, connect } = connector(fake({ list: async () => [summary(), summary({ id: "dep-1111111111111111", name: "other" })] }));
    const run = capture();
    expect(await deployListCommand(parseDeployArgs(await remote("list", ["--json", "--timeout", "5", "--name", "other"])), run.io, createDeployOutputRedactor(), connect)).toBe(0);
    expect(seen[0]?.timeoutMs).toBe(5_000);
    const printed = JSON.parse(run.out.join("\n")) as { deployments: { name: string; id: string }[] };
    expect(printed.deployments.map((item) => [item.name, item.id])).toEqual([["other", "dep-1111111111111111"]]);
  });

  it("says on stderr, with exit 1, when no deployment has the --name", async () => {
    const run = capture();
    const { connect } = connector(fake({ list: async () => [summary()] }));
    expect(await deployListCommand(parseDeployArgs(await remote("list", ["--json", "--name", "missing"])), run.io, createDeployOutputRedactor(), connect)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err).toEqual(["No deployment named missing."]);
  });

  it("says when the workspace has no deployments", async () => {
    const run = capture();
    expect(await deployListCommand(parseDeployArgs(await remote("list")), run.io, createDeployOutputRedactor(), connector(fake({ list: async () => [] })).connect)).toBe(0);
    expect(run.out).toEqual(["No deployments in this workspace."]);
  });

  it("never prints the token, even when the control plane echoes it", async () => {
    const client = fake({ list: async () => [summary({ url: `https://served.example/?t=${TOKEN}`, name: "sample" })] });
    for (const asJson of [false, true]) {
      const run = capture();
      expect(await deployListCommand(parseDeployArgs(await remote("list", asJson ? ["--json"] : [])), run.io, createDeployOutputRedactor(), connector(client).connect)).toBe(0);
      expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
      expect(run.out.join("\n")).toContain("[redacted]");
    }
  });

  it("calls <url>/workspace/deployments with the token and no redirects, and adds the credential hint to a refusal", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ error: { code: "unauthorized", message: `bad ${TOKEN}` } }, 401));
    const run = capture();
    expect(await deployCommand(await remote("list"), run.io)).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe(`${BASE}/workspace/deployments`);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(init?.redirect).toBe("error");
    expect(run.out).toEqual([]);
    const err = run.err.join("\n");
    expect(err).toContain("HTTP 401");
    expect(err).toContain("Check --token-file or OMEGA_CONTROL_PLANE_TOKEN");
    expect(err).not.toContain(TOKEN);
  });
});
