import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

// `omega runs stats` against a server whose run list refuses the caller says so, with the status and the server's reason,
// and exits non-zero; it does not report an empty window. An empty window says no runs were visible to this caller and
// names the two permissions a scoped identity needs, since a restrictive runs:search filter also gives an empty list.

const NOW = "2026-03-10T12:00:00.000Z";
const token = "SYNTHETICstatsRefusal000TEST";
const dirs: string[] = [], servers: Server[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A run list answering `status` with `body` for every page. */
async function stats(status: number, body: unknown, ...args: string[]) {
  const root = fileURLToPath(new URL("../../../.omega/runs-stats/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "refusal-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const server = createServer((_req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let text = "", err = "";
  const code = await runsCommand(["stats", "--since", "1h", ...args, "--server", url, "--token-file", tokenFile],
    { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
  return { code, text, err };
}

describe("omega runs stats when the run list is refused or empty", () => {
  it.each(["table", "--json"])("a 403 run list prints the refusal with its reason and exits non-zero (%s)", async (mode) => {
    const r = await stats(403, { error: { code: "forbidden", message: "Not permitted." } }, ...(mode === "table" ? [] : [mode]));
    expect(r.code).toBe(3);
    expect(r.text).toBe("");
    expect(r.err).toBe("error: Run list refused: HTTP 403 Not permitted.\n");
    expect(`${r.text}${r.err}`).not.toContain("no runs in this window.");
    expect(r.err).not.toContain("Run list request failed.");
  });

  it("a 401 run list names its status and reason too", async () => {
    const r = await stats(401, { error: { code: "unauthorized", message: "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it." } });
    expect(r.code).toBe(3);
    expect(r.err).toBe("error: Run list refused: HTTP 401 No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.\n"
      + "On a server with project authentication, keep the bearer and send a user credential for the project's authenticate hook with --project-auth-file <file>; the file holds the value the hook reads from x-omega-project-authorization.\n");
  });

  it("a refusal whose reason echoes the bearer token prints no part of it", async () => {
    const r = await stats(403, { error: { code: "forbidden", message: `${"x".repeat(480)} ${token} refused` } });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/^error: Run list refused: HTTP 403 x+/);
    expect(r.err).not.toContain(token.slice(0, 12));
  });

  it("an empty window says no runs were visible to this caller and to check both policy filters", async () => {
    const r = await stats(200, { runs: [], total: 0, nextOffset: null });
    expect(r.code).toBe(0);
    const [first, , last] = r.text.split("\n");
    expect(first).toMatch(/: no runs were visible to this caller in this window\.$/);
    expect(last).toBe("If you expected runs here, check that both policy filters, runs:search and runs:read, match this caller's runs.");
    expect(r.text).not.toContain("no runs in this window.");
  });
});
