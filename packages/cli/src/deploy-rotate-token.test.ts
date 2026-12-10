import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DeploymentControlPlane, DeploymentDetail, DeploymentSummary } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { deployRotateTokenCommand } from "./deploy-rotate-token.js";

// A fake deployments client, or a fetch fixture: no control plane, Docker or network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-management-token";
const ISSUED = "issued-access-token-value";
const ID = "dep-0123456789abcdef";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function project() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-rotate-"));
  directories.push(dir);
  const file = path.join(dir, "management-token");
  await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
  return {
    dir,
    args: (extra: readonly string[] = []) => ["rotate-token", "--control-plane", BASE, "--token-file", file, "--project", dir, "--name", "sample", ...extra],
    tokenFile: () => controlPlaneTokenStore(dir, BASE, "sample").file(ID)
  };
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

function detail(overrides: Partial<DeploymentDetail> = {}): DeploymentDetail {
  return { ...summary(), revisions: [], operation: null, ...overrides };
}

/** A client whose rotation hands `ISSUED` to the caller's callback, as a control plane's first answer does. */
function issuing(answer: DeploymentDetail = detail()): DeploymentControlPlane {
  return fake({
    find: async () => summary(),
    rotateToken: async (id, options) => { await options.onAccessToken(ISSUED, id); return { deployment: answer, issued: true }; }
  });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("omega deploy rotate-token: arguments", () => {
  it("needs --name, and is documented in the deploy help with its --yes", () => {
    expect(parseDeployArgs(["rotate-token", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--yes"]))
      .toMatchObject({ action: "rotate-token", target: "control-plane", name: "sample", yes: true });
    expect(() => parseDeployArgs(["rotate-token", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    // With --local-docker, rotate-token rotates a local deployment's token (deploy-local-rotate-token.test.ts).
    expect(parseDeployArgs(["rotate-token", "--local-docker", "--name", "sample"])).toMatchObject({ action: "rotate-token", target: "local-docker" });
    expect(deployHelp()).toContain("omega deploy rotate-token --control-plane <url> --token-file <path> --name <name> --yes [--project <dir>] [--json]");
    // The --control-plane section points at the verb, not only at a control plane's UI.
    const recovery = deployHelp().split("\n").find((line) => line.includes("Issued tokens still require disk recovery")) ?? "";
    expect(recovery).toContain("omega deploy rotate-token issues a new one");
    expect(recovery).not.toContain("UI/rotation route");
  });

  it("asks for --yes before reading the token or making a request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const run = capture();
    expect(await deployCommand(["rotate-token", "--control-plane", BASE, "--token-file", "/missing/token", "--name", "sample"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("Repeat with --yes to confirm.");
    expect(run.err.join("\n")).not.toContain("Could not read --token-file");
    expect(run.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("omega deploy rotate-token: the new token", () => {
  it("saves the new token 0600 where omega deploy keeps a deployment's token, and prints only its path", async () => {
    const p = await project();
    const run = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), run.io, createDeployOutputRedactor(), () => issuing())).toBe(0);
    const file = p.tokenFile();
    expect(await readFile(file, "utf8")).toBe(`${ISSUED}\n`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(run.out).toEqual([
      "Issued a new access token for sample.", `  Token file      ${file} (send its contents as Authorization: Bearer)`,
      "  If the old token may have been seen by someone else, delete every cron made before this rotation and create again the ones you want.",
      "  Crons           could not be listed: this project has no saved access token for sample. List them with omega deploy cron list."
    ]);
    expect([...run.out, ...run.err].join("\n")).not.toContain(ISSUED);
    expect([...run.out, ...run.err].join("\n")).not.toContain(TOKEN);
  });

  it("prints the token file in one JSON object with --json, and redacts the new token wherever the answer echoes it", async () => {
    const p = await project();
    const run = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes", "--json"])), run.io, createDeployOutputRedactor(), () => issuing(detail({ message: `rotated to ${ISSUED}` })))).toBe(0);
    const printed = JSON.parse(run.out.join("\n")) as { tokenFile: string; deployment: { id: string; message: string } };
    expect(printed.tokenFile).toBe(p.tokenFile());
    expect(printed.deployment.id).toBe(ID);
    expect(printed.deployment.message).toBe("rotated to [redacted]");
    expect(run.out.join("\n")).not.toContain(ISSUED);
  });

  it("saves nothing and exits nonzero when the answer carries no new token", async () => {
    const p = await project();
    const client = fake({ find: async () => summary(), rotateToken: async () => ({ deployment: detail(), issued: false }) });
    await expect(deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), capture().io, createDeployOutputRedactor(), () => client))
      .rejects.toThrow("without a new access token");
    await expect(stat(p.tokenFile())).rejects.toThrow();
  });

  it("says where the issued token could not be saved, by errno, without printing it", async () => {
    const p = await project();
    await mkdir(p.tokenFile(), { recursive: true });
    const caught = await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), capture().io, createDeployOutputRedactor(), () => issuing())
      .then(() => undefined, (error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("could not be saved");
    expect(message).toContain(p.tokenFile());
    expect(message).toContain("EISDIR");
    expect(message).not.toContain(ISSUED);
  });

  it("posts to the access-token route with a fresh Idempotency-Key, through deploy's own dispatch", async () => {
    const p = await project();
    const view = { id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3 };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === `${BASE}/workspace/deployments` && init?.method === "GET") return json({ deployments: [view] });
      if (url === `${BASE}/workspace/deployments/${ID}/access-token` && init?.method === "POST") return json({ ...view, accessToken: ISSUED });
      throw new Error("Unexpected fixture request");
    });
    const run = capture();
    expect(await deployCommand(p.args(["--yes", "--json"]), run.io)).toBe(0);
    const post = fetchSpy.mock.calls.find(([, init]) => init?.method === "POST");
    expect(new Headers(post?.[1]?.headers).get("idempotency-key")).toMatch(/^omega-rotate-token-[0-9a-f-]{36}$/);
    expect(new Headers(post?.[1]?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    const printed = JSON.parse(run.out.join("\n")) as { tokenFile: string; idempotencyKey?: unknown };
    expect(await readFile(printed.tokenFile, "utf8")).toBe(`${ISSUED}\n`);
    // --json names the key that was sent, at the top level.
    expect(printed.idempotencyKey).toBe(new Headers(post?.[1]?.headers).get("idempotency-key"));
    expect([...run.out, ...run.err].join("\n")).not.toContain(ISSUED);
  });
});

describe("omega deploy rotate-token: the deployment's crons", () => {
  const OLD = "old-deployment-access-token";
  const OLD_TOKEN_SEEN = "If the old token may have been seen by someone else, delete every cron made before this rotation and create again the ones you want.";
  const cron = (id: string, createdBy: string) => ({
    id, schedule: "@daily", timezone: "UTC", entry: "greet", threadId: null, paused: false, nextRunAt: "2026-11-13T00:00:00.000Z",
    lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: "2026-11-01T00:00:00.000Z", createdBy
  });

  it("lists them before rotating, read with the token being replaced: id, schedule, and when and by which token each was made", async () => {
    const p = await project();
    controlPlaneTokenStore(p.dir, BASE, "sample").save(OLD, ID);
    const order: string[] = [];
    const reads: Array<{ url: string; token: string }> = [];
    const client = fake({
      find: async () => summary(),
      rotateToken: async (id, options) => { order.push("rotate"); await options.onAccessToken(ISSUED, id); return { deployment: detail(), issued: true }; }
    });
    const run = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), run.io, createDeployOutputRedactor(), () => client, async (url, token) => {
      order.push("crons");
      reads.push({ url, token });
      return { crons: [cron("cron_a", "sha256:0123456789ab"), cron("cron_b", "sha256:ba9876543210")], limit: 50 };
    })).toBe(0);
    expect(order).toEqual(["crons", "rotate"]);
    expect(reads).toEqual([{ url: "https://served.example", token: OLD }]);
    expect(run.out.slice(2)).toEqual([
      "  Crons           2 on this deployment; each keeps running after the rotation:",
      "    cron_a  @daily (UTC)  made 2026-11-01T00:00:00.000Z by sha256:0123456789ab",
      "      pause or delete it with omega deploy cron pause|delete cron_a",
      "    cron_b  @daily (UTC)  made 2026-11-01T00:00:00.000Z by sha256:ba9876543210",
      "      pause or delete it with omega deploy cron pause|delete cron_b",
      `  ${OLD_TOKEN_SEEN}`
    ]);
    expect([...run.out, ...run.err].join("\n")).not.toContain(OLD);
    expect([...run.out, ...run.err].join("\n")).not.toContain(ISSUED);
  });

  it("puts them in the JSON result, says when there are none or they could not be read, and rotates anyway", async () => {
    const p = await project();
    controlPlaneTokenStore(p.dir, BASE, "sample").save(OLD, ID);
    const listed = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes", "--json"])), listed.io, createDeployOutputRedactor(), () => issuing(),
      async () => ({ crons: [cron("cron_a", "sha256:0123456789ab")], limit: 50 }))).toBe(0);
    expect((JSON.parse(listed.out.join("\n")) as { crons: unknown }).crons).toMatchObject([{ id: "cron_a", createdBy: "sha256:0123456789ab" }]);
    const none = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), none.io, createDeployOutputRedactor(), () => issuing(),
      async () => ({ crons: [], limit: 50 }))).toBe(0);
    expect(none.out.slice(2)).toEqual(["  Crons           none on this deployment", `  ${OLD_TOKEN_SEEN}`]);
    const failed = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), failed.io, createDeployOutputRedactor(), () => issuing(),
      async () => { throw new Error("https://served.example did not answer in time."); })).toBe(0);
    expect(failed.out.at(-1)).toBe("  Crons           could not be listed: https://served.example did not answer in time.");
    expect(failed.out[0]).toBe("Issued a new access token for sample.");
    const noUrl = capture();
    const unlisted = fake({
      find: async () => summary({ url: null }),
      rotateToken: async (id, options) => { await options.onAccessToken(ISSUED, id); return { deployment: detail({ url: null }), issued: true }; }
    });
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), noUrl.io, createDeployOutputRedactor(), () => unlisted,
      async () => { throw new Error("must not read"); })).toBe(0);
    expect(noUrl.out.at(-1)).toBe("  Crons           could not be listed: sample has no URL.");
  });

  it("reads them only from an https URL, or plain http on this machine, and rotates anyway", async () => {
    const p = await project();
    controlPlaneTokenStore(p.dir, BASE, "sample").save(OLD, ID);
    const plain = capture();
    const client = fake({
      find: async () => summary({ url: "http://served.example" }),
      rotateToken: async (id, options) => { await options.onAccessToken(ISSUED, id); return { deployment: detail({ url: "http://served.example" }), issued: true }; }
    });
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), plain.io, createDeployOutputRedactor(), () => client,
      async () => { throw new Error("must not read"); })).toBe(0);
    expect(plain.out[0]).toBe("Issued a new access token for sample.");
    expect(plain.out.at(-1)).toBe("  Crons           could not be listed: The control plane gave sample a URL this command does not send its access token to; it takes https (plain http only on this machine), without credentials, query or fragment.");
    expect(plain.out.join("\n")).not.toContain(OLD);
  });

  it("says what to do if the old token may have been seen, with a listing or none: in the text, in the JSON result, and on both docs pages", async () => {
    const p = await project();
    controlPlaneTokenStore(p.dir, BASE, "sample").save(OLD, ID);
    const listed = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes", "--json"])), listed.io, createDeployOutputRedactor(), () => issuing(),
      async () => ({ crons: [cron("cron_a", "sha256:0123456789ab")], limit: 50 }))).toBe(0);
    expect((JSON.parse(listed.out.join("\n")) as { cronsAdvice?: unknown }).cronsAdvice).toBe(OLD_TOKEN_SEEN);
    const none = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes", "--json"])), none.io, createDeployOutputRedactor(), () => issuing(),
      async () => ({ crons: [], limit: 50 }))).toBe(0);
    expect((JSON.parse(none.out.join("\n")) as { cronsAdvice?: unknown }).cronsAdvice).toBe(OLD_TOKEN_SEEN);
    const noneText = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), noneText.io, createDeployOutputRedactor(), () => issuing(),
      async () => ({ crons: [], limit: 50 }))).toBe(0);
    expect(noneText.out.slice(2)).toEqual(["  Crons           none on this deployment", `  ${OLD_TOKEN_SEEN}`]);
    for (const page of ["docs/public-docs/deploy/crons.md", "docs/public-docs/reference/cli/deploy.md"]) {
      expect(await readFile(fileURLToPath(new URL(`../../../${page}`, import.meta.url)), "utf8"), page).toContain(OLD_TOKEN_SEEN);
    }
  });

  it("says it too when the crons cannot be read, then one line that says they could not be listed and why: in the text and in the JSON result", async () => {
    const p = await project();
    controlPlaneTokenStore(p.dir, BASE, "sample").save(OLD, ID);
    const plainUrl = () => fake({
      find: async () => summary({ url: "http://served.example" }),
      rotateToken: async (id, options) => { await options.onAccessToken(ISSUED, id); return { deployment: detail({ url: "http://served.example" }), issued: true }; }
    });
    const notHttps = "could not be listed: The control plane gave sample a URL this command does not send its access token to; " +
      "it takes https (plain http only on this machine), without credentials, query or fragment.";
    const unreachable = "could not be listed: https://served.example could not be reached, or answered with a redirect, which this command " +
      "does not follow. Check that the deployment is live with omega deploy status.";
    // The found URL is not https: nothing is sent to it.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const plain = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), plain.io, createDeployOutputRedactor(), plainUrl)).toBe(0);
    expect(plain.out.slice(2)).toEqual([`  ${OLD_TOKEN_SEEN}`, `  Crons           ${notHttps}`]);
    const plainJson = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes", "--json"])), plainJson.io, createDeployOutputRedactor(), plainUrl)).toBe(0);
    expect(JSON.parse(plainJson.out.join("\n"))).toMatchObject({ crons: null, cronsAdvice: OLD_TOKEN_SEEN, cronsNote: notHttps });
    expect(fetchSpy).not.toHaveBeenCalled();
    // The deployment did not answer: the listing's own error, read through the command's own reader.
    const silent = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes"])), silent.io, createDeployOutputRedactor(), () => issuing())).toBe(0);
    expect(silent.out[0]).toBe("Issued a new access token for sample.");
    expect(silent.out.slice(2)).toEqual([`  ${OLD_TOKEN_SEEN}`, `  Crons           ${unreachable}`]);
    const silentJson = capture();
    expect(await deployRotateTokenCommand(parseDeployArgs(p.args(["--yes", "--json"])), silentJson.io, createDeployOutputRedactor(), () => issuing())).toBe(0);
    expect(JSON.parse(silentJson.out.join("\n"))).toMatchObject({ crons: null, cronsAdvice: OLD_TOKEN_SEEN, cronsNote: unreachable });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const run of [plain, plainJson, silent, silentJson]) {
      expect([...run.out, ...run.err].join("\n")).not.toContain(OLD);
      expect([...run.out, ...run.err].join("\n")).not.toContain(ISSUED);
    }
  });
});
