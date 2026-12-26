// What `omega serve` says after a restart: which runs an earlier server left unfinished, and which cron times passed
// while no server was running. Front server, Studio, worker and a real SQLite store; the cron loop's clock is the test's.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const handles: AgentServerHandle[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A project server on a store of its own; `lines` keeps what the servers wrote to standard error. */
async function project() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-restart-lines-"));
  dirs.push(dir);
  const store = path.join(dir, "studio.sqlite"),
    token = mintServeToken(),
    time = { now: Date.parse("2026-11-12T10:00:30.000Z") };
  const written: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  const start = async () => {
    const handle = await startAgentServer({
      projectPath: FIXTURE,
      port: 0,
      token,
      storePath: store,
      graceMs: 100,
      crons: { clock: () => time.now, tickMs: 25 },
    });
    handles.push(handle);
    return {
      handle,
      client: new StudioClient({ baseUrl: handle.url, token }),
      stop: async () => {
        await handle.close();
        handles.splice(handles.indexOf(handle), 1);
      },
    };
  };
  return {
    store,
    token,
    time,
    start,
    lines: (part: string) =>
      written
        .join("")
        .split("\n")
        .filter((line) => line.includes(part)),
  };
}

describe("omega serve after a restart", () => {
  it("names the runs an earlier server left running, once, and how to continue them", async () => {
    const { store, start, lines } = await project();
    const first = await start();
    const run = await first.client.run({ entry: "wait", input: {} }, { background: true });
    await first.stop();
    // A killed process leaves its run as running, owned by a server that is gone.
    const left = await StudioDevStore.open({ location: store });
    left.sqlite
      .prepare(
        "UPDATE studio_runs SET status = 'running', interrupted_at = NULL, owner_pid = ?, owner_server = 'gone', owner_attempt = 'gone' WHERE id = ?",
      )
      .run(process.pid, run.id);
    left.close();
    expect(lines("cut off")).toEqual([]);
    const second = await start();
    expect(lines("cut off")).toEqual([
      `omega serve: 1 run was cut off when an earlier server stopped: ${run.id}. An interrupted run does not go on by itself: ` +
        "press Continue in Studio, or POST /studio/v1/runs/<run id>/continue. One that stopped before its first checkpoint has to be started again",
    ]);
    expect((await second.client.continueRun(run.id)).status).toBe("succeeded");
    await second.stop();
    await start();
    expect(lines("cut off")).toHaveLength(1);
  }, 90_000);

  it("names a cron whose times passed while no server was running, once, with its next run", async () => {
    const { token, time, start, lines } = await project();
    const first = await start();
    const created = (await (
      await fetch(`${first.handle.url}/studio/v1/crons`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ schedule: "@hourly", entry: "greet", input: { name: "Ada" } }),
      })
    ).json()) as { id: string };
    await first.stop();
    time.now = Date.parse("2026-11-12T12:30:00.000Z");
    await start();
    await vi.waitFor(
      () => {
        expect(lines("did not run")).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(lines("did not run")).toEqual([
      `omega serve: cron ${created.id} (greet) did not run from 2026-11-12T11:00:00.000Z to 2026-11-12T12:00:00.000Z: the server was stopped or busy ` +
        `for more than a minute. Next run: 2026-11-12T13:00:00.000Z. To run it now: POST /studio/v1/crons/${created.id}/run`,
    ]);
  }, 90_000);
});
