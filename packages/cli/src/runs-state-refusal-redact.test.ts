// A refusal from the server is redacted whole before it is cut for display: a reason longer than the display cut that
// repeats the bearer token prints [redacted] for every copy and no fragment of the token.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

const token = "fixture-redact-bearer-token-0123456789";
const dirs: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function refusing(status: number, message: string): Promise<{ url: string; tokenFile: string }> {
  const root = fileURLToPath(new URL("../../../.omega/runs-state-redact/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "forbidden", message } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokenFile };
}

describe("omega runs state with a long refusal that repeats the bearer", () => {
  it.each([401, 403])("prints every copy as [redacted] and no fragment of the token (HTTP %i)", async (status) => {
    // 14 copies of the token make a reason of 546 characters, so a cut at 500 before redaction splits the 13th copy.
    const { url, tokenFile } = await refusing(status, Array.from({ length: 14 }, () => token).join(" "));
    let err = "";
    const code = await runsCommand(["state", "run-1", "--server", url, "--token-file", tokenFile], { stdout: () => undefined, stderr: (text) => { err += text; } });
    expect(code).toBe(1);
    expect(err).toContain(`The server refused the request (HTTP ${status}, forbidden): [redacted] [redacted]`);
    expect(err).not.toContain(token.slice(0, 12));
  });
});
