// A deployment that was stopped and started again: `omega deploy start --local-docker` clears the stop by writing
// `stopped: null` into the record. run-history, restart and redeploy (without --revision, which takes restart's path) read
// that record. A cleared stop is not a stop: they serve as for a deployment with no stop recorded, and a stop that is
// in place is refused as before. Synthetic Docker, fetch and /health: no daemon, no network beyond 127.0.0.1.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { restartLocalDocker } from "./local-docker-restart.js";
import { localDockerRunHistory } from "./local-docker-runs.js";
import * as records from "./local-record.js";

const NAME = "started-again", PREFIX = records.DEFAULT_RESOURCE_PREFIX, NAMES = records.localNames(PREFIX, NAME);
const ID = "e".repeat(64), TOKEN = `synthetic-start-token-${"s".repeat(21)}`;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const STOP = { at: "2026-11-28T16:19:41.081Z", by: "cli", cancelInFlight: false };
const RUNS_PAGE = { runs: [{ id: "run-1", status: "succeeded", createdAt: "2026-11-28T10:00:00Z", updatedAt: "2026-11-28T10:05:00Z", threadId: null }], nextOffset: null };
let root: string, server: Server, port: number;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-started-again-")));
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok", deployment: { revision: 1 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

/** An unmanaged record with revision 1 live; `stopped` is put in the file as the stop or the start left it. */
function record(stopped: typeof STOP | null): void {
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port, volume: NAMES.volume, studio: true, current: 1,
    revisions: [{ revision: 1, image: NAMES.image(1), container: NAMES.container(1), createdAt: "2026-11-28T09:00:00.000Z", status: "live" as const,
      bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64) }] } as records.LocalDeploymentRecord);
  const file = path.join(records.recordDirectory(root, NAME), "deployment.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), stopped }));
  writeFileSync(records.tokenFileOf(root, NAME), `${TOKEN}\n`, { mode: 0o600 });
}

/** Docker holding this deployment's own running container on a local socket, its serve port on 127.0.0.1:<port>. */
function docker() {
  const calls: string[][] = [];
  const owner = createHash("sha256").update(root).digest("hex");
  const labels = { [records.LABELS.managed]: "local-docker", [records.LABELS.owner]: owner, [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX, [records.LABELS.revision]: "1" };
  const runner: DockerRunner = async (args) => {
    calls.push([...args]);
    const own = (ref: string | undefined) => ref === ID || ref === NAMES.container(1);
    if (args[0] === "restart") return { ...OK, stdout: ID };
    if (args[0] === "context" && args[1] === "inspect") return { ...OK, stdout: "unix:///var/run/docker.sock\n" };
    if (args[0] === "port" && own(args[1]) && args[2] === `${SERVE_CONTAINER_PORT}/tcp`) return { ...OK, stdout: `127.0.0.1:${port}\n` };
    if (args[0] === "container" && args[1] === "inspect" && args.includes("{{.State.Status}}") && own(args.at(-1))) return { ...OK, stdout: "running\n" };
    if (args.includes("{{.State.Running}} {{.RestartCount}}") || args.includes("{{.State.Running}}")) return { ...OK, stdout: "true 0" };
    if (args[0] === "container" && args[1] === "inspect" && own(args.at(-1))) {
      return { ...OK, stdout: JSON.stringify({ id: ID, image: "sha256:started", labels, state: { Status: "running", Running: true } }) };
    }
    return { code: 1, stdout: "", stderr: `Error: scripted Docker has no answer for ${args.join(" ")}` };
  };
  return { runner, calls };
}

function runsFetch() {
  const sent: string[] = [];
  const fetch = async (url: string | URL | Request): Promise<Response> => {
    sent.push(String(url));
    return new Response(JSON.stringify(RUNS_PAGE), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as typeof globalThis.fetch, sent };
}

describe("a deployment started again after a stop", () => {
  it("STARTED-AGAIN-RUN-HISTORY: run-history reads the run index when the start cleared the stop (stopped: null)", async () => {
    record(null);
    const runtime = runsFetch();
    const page = await localDockerRunHistory({ projectRoot: root, name: NAME, fetch: runtime.fetch, docker: docker().runner });
    expect(page).toMatchObject({ runs: [{ runId: "run-1", status: "succeeded" }], nextCursor: null });
    expect(runtime.sent).toHaveLength(1);
  });

  it("STARTED-AGAIN-RUN-HISTORY-STOPPED: run-history refuses while a stop is in place and sends nothing", async () => {
    record(STOP);
    const runtime = runsFetch();
    await expect(localDockerRunHistory({ projectRoot: root, name: NAME, fetch: runtime.fetch, docker: docker().runner }))
      .rejects.toThrow(`${NAME} is stopped, so its run index is not served.`);
    expect(runtime.sent).toEqual([]);
  });

  it("STARTED-AGAIN-RESTART: restart (and redeploy without --revision) restarts the live container when the start cleared the stop", async () => {
    record(null);
    const fake = docker();
    const done = await restartLocalDocker({ projectRoot: root, name: NAME, docker: fake.runner, healthTimeoutMs: 5000 });
    expect(done).toMatchObject({ name: NAME, revision: 1, container: ID.slice(0, 12), url: `http://127.0.0.1:${port}` });
    expect(fake.calls.filter((args) => args[0] === "restart")).toEqual([["restart", "--time", "30", ID]]);
  });

  it("STARTED-AGAIN-RESTART-STOPPED: restart refuses while a stop is in place and restarts nothing", async () => {
    record(STOP);
    const fake = docker();
    await expect(restartLocalDocker({ projectRoot: root, name: NAME, docker: fake.runner, healthTimeoutMs: 5000 }))
      .rejects.toThrow("A cutover is pending or the deployment is stopped");
    expect(fake.calls.filter((args) => args[0] === "restart")).toEqual([]);
  });
});
