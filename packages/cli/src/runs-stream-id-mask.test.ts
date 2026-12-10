// `omega runs stream` masks the project credential in a server-sent event's id before the line is cut for display, as it
// does for the event's data and name: a credential that straddles the 2000-character cut prints no fragment. The server
// is a fake that echoes the credential; the credential and the bearer are synthetic marker words.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

const SCRATCH = fileURLToPath(new URL("../../../.omega/runs-stream-id-mask/", import.meta.url));
const TOKEN = "synthetic-serve-bearer-for-stream-id-0000";
const CREDENTIAL = "synthetic-user-credential-stream-id-marker";
const dirs: string[] = [], servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** `omega runs stream run-1` against a server that sends one event with `id`, then `studio.end`. */
async function stream(id: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "case-")); dirs.push(dir);
  const tokenFile = path.join(dir, "token"), credentialFile = path.join(dir, "user.credential");
  await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(credentialFile, `${CREDENTIAL}\n`, { mode: 0o600 });
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`id: ${id}\nevent: studio.step\ndata: {"ok":true}\n\nevent: studio.end\ndata: {}\n\n`);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  let out = "", err = "";
  const code = await runsCommand(["stream", "run-1", ...args, "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--token-file", tokenFile,
    "--project-auth-file", credentialFile], { stdout: (text) => { out += text; }, stderr: (text) => { err += text; } });
  return { code, out, err };
}

describe("omega runs stream masks the project credential in an event id", () => {
  it("masks an id that holds the credential across the 2000-character cut, so no prefix of it prints", async () => {
    const r = await stream(`${"x".repeat(1990)}${CREDENTIAL}`);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(CREDENTIAL.slice(0, 8));
    expect(r.out.split("\n")[0]).toMatch(/^x{1990}\[redacted\]/);
  });

  it("prints a short id that holds the credential as [redacted]", async () => {
    const r = await stream(`step-${CREDENTIAL}`);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toBe("step-[redacted]  studio.step  {\"ok\":true}");
  });

  it("masks the id in --json output too", async () => {
    const r = await stream(`step-${CREDENTIAL}`, "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out.split("\n")[0]!)).toMatchObject({ id: "step-[redacted]", event: "studio.step" });
    expect(r.out).not.toContain(CREDENTIAL);
  });
});
