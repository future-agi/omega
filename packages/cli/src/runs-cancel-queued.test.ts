import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";
import { ownField } from "./own-fields.js";

// `omega runs cancel` on a run that was still queued (`omega runs create --after-seconds 900`): Studio cancels it and answers
// with its view, which has no trace (`traceId: ""`), no steps and no checkpoints, because it never started. The command
// says it was cancelled and exits 0, as for a run that had started. Loopback fixture; the answer is the shape a built
// omega dev gave for such a run.
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-cancel-queued-token-0123456789";
const RUN = "workflow_run_a126da61-f530-4fd5-9ed3-867a99b0237f";
const cancelledQueued = {
  id: RUN, workflowId: "support", traceId: "", status: "cancelled", createdAt: "2026-11-28T12:20:29.318Z", updatedAt: "2026-11-28T12:20:29.368Z",
  startedAt: "2026-11-28T12:20:29.318Z", endedAt: "2026-11-28T12:20:29.368Z", output: null, supersteps: 0, steps: [], checkpoints: [],
  threadId: null, entryId: "support",
  policy: { multitaskStrategy: null, onDisconnect: "continue", afterSeconds: 900, durability: "sync", startAfter: "2026-11-28T12:35:29.318Z", rerunOf: null },
  model: { effective: "support-function-deterministic", source: "agent" }
};

afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(answer: unknown) {
  const root = fileURLToPath(new URL("../../../.omega/runs-cancel-queued/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: { method: string; path: string }[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ method: ownField(req, "method") ?? "", path: ownField(req, "url") ?? "" });
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const remote = async (...args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand([...args, "--server", url, "--token-file", tokenFile], { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  return { seen, remote, url };
}

describe("omega runs cancel on a queued run", () => {
  it("exits 0 with a success line when the server cancelled the run", async () => {
    const f = await fixture(cancelledQueued);
    const r = await f.remote("cancel", RUN);
    expect(r.err).not.toContain("Invalid run response");
    expect(r.code).toBe(0);
    expect(r.text).toContain(`cancelled ${RUN}  cancelled`);
    expect(f.seen).toEqual([{ method: "POST", path: `/studio/v1/runs/${RUN}/cancel` }]);
  });

  it("--json prints the cancelled run's summary", async () => {
    const f = await fixture(cancelledQueued);
    const r = await f.remote("cancel", RUN, "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.text)).toMatchObject({ store: f.url, run: { id: RUN, status: "cancelled" } });
  });

  it("an answer for another run is still refused", async () => {
    const f = await fixture({ ...cancelledQueued, id: "workflow_run_other" });
    const r = await f.remote("cancel", RUN);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Invalid run response.");
  });
});
