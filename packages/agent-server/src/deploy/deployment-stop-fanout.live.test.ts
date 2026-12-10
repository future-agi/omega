// Docker transport proof, not a Studio refusal proof: S1a is absent at this base.
// A real serve fixture runs alongside the production loopback control listener with
// deterministic injected callbacks. While stopped, that fixture's next activate is refused.
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { stopDeploymentReplicas, resumeDeploymentReplicas } from "./deployment-stop-fanout.js";
import { spawnDocker } from "./docker-runner.js";
import { deployLocalDocker } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { revisionControlExec } from "./revision-control-client.js";
import { mintRevisionControlCredential, revisionControlDigest } from "../serve/token.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const fixture = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const docker = spawnDocker();
const port = 8791;
const runtime = { deploymentId: "stop-fanout-live", revision: 1, runtimeId: "control-fixture", incarnation: "control-boot" };
const activation = { operationId: "fixture-work", runtime, expectedAdmissionGeneration: 2 };
const fence = { runtime, expectedAdmissionGeneration: 3 };
// The listener and client are product code; this injected admission gate is a test double.
const listener = `
const entry = import.meta.resolve("@omega/agent-server");
const { startRevisionControlServer } = await import(new URL("./serve/revision-control.js", entry));
const { writeFile } = await import("node:fs/promises");
const runtime = ${JSON.stringify(runtime)};
const receipt = { protocol: 1, phase: "active", operationId: "fixture-work", runtime, committedAdmissionGeneration: 3 };
let stopped = null;
await startRevisionControlServer({ host: "127.0.0.1", port: ${port}, tokenDigest: process.env.FANOUT_CONTROL_DIGEST,
  ready: async () => ({ protocol: 1, phase: "prepared", runtime }), state: async () => receipt,
  activate: async () => { if (stopped !== null) throw new Error("deployment_stopped"); return receipt; },
  stop: async request => {
    stopped ??= { at: new Date().toISOString(), by: request.by, reason: request.reason, cancelInFlight: false };
    await writeFile("/data/fanout-stop-fixture.json", JSON.stringify(stopped)); return stopped;
  },
  resume: async () => { stopped = null; await writeFile("/data/fanout-stop-fixture.json", "null"); return null; }
});
`;
const mutation = `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { credential } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const response = await fetch("http://127.0.0.1:${port}/revision/activate", {
  method: "POST", signal: AbortSignal.timeout(2000),
  headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
  body: ${JSON.stringify(JSON.stringify(activation))}
});
process.stdout.write(JSON.stringify({ status: response.status, body: await response.json() }) + "\\n");
`;

describe.skipIf(!LIVE)("stop fan-out on real Docker (control-only fallback)", () => {
  it("measures stop to the next control mutation's refusal below five seconds, then resumes", async context => {
    const available = await docker(["info"]).catch(() => null);
    if (available === null || available.code !== 0) { context.skip(); return; }
    const directory = await mkdtemp(path.join(tmpdir(), "omega-stop-live-"));
    const root = path.join(directory, "project");
    const name = runtime.deploymentId, prefix = "stopfanout";
    try {
      await cp(fixture, root, { recursive: true });
      const deployed = await deployLocalDocker({ projectPath: root, name, prefix, docker,
        env: { SERVE_FIXTURE_WAIT_FOR_DRAIN: "http://127.0.0.1:8080/health" } });
      const bearer = (await readFile(deployed.tokenFile, "utf8")).trim();
      const client = new StudioClient({ baseUrl: deployed.url, token: bearer });
      const inspect = await docker(["container", "inspect", "--format", "{{.Id}}", deployed.container]);
      expect(inspect.code).toBe(0);
      const id = inspect.stdout.trim();
      const credential = mintRevisionControlCredential();
      const boot = await docker(["exec", "--detach", "--workdir", "/srv/omega", "-e", "FANOUT_CONTROL_DIGEST", id, "node", "--input-type=module", "-e", listener],
        { env: { FANOUT_CONTROL_DIGEST: revisionControlDigest(credential) } });
      expect(boot.code).toBe(0);
      await expect.poll(async () => revisionControlExec(docker, id, port, credential, runtime, "ready").then(() => true, () => false),
        { timeout: 30_000, interval: 100 }).toBe(true);
      const inFlight = await client.run({ entry: "wait", input: {} }, { background: true });
      expect(inFlight.status).toBe("running");
      const replicas = [{ id, fence }];
      let opSeq = 0;
      const options = { replicas, request: { by: "live-fixture", reason: "control-only timing proof" }, deadlineMs: 4_500, retries: 0,
        allocateOpSeq: async () => ++opSeq,
        control: async (replica: typeof replicas[number], verb: "stop" | "resume", request: Parameters<typeof revisionControlExec>[6]) =>
          (await revisionControlExec(docker, replica.id, port, credential, runtime, verb, request)).stopped };
      const mutate = async () => {
        const result = await docker(["exec", "-i", "-u", "0", id, "node", "--input-type=module", "-e", mutation],
          { input: JSON.stringify({ credential }) + "\n", timeoutMs: 3_000 });
        expect(result.code).toBe(0);
        return JSON.parse(result.stdout) as { status: number; body: unknown };
      };
      expect((await mutate()).status).toBe(200);
      const started = performance.now();
      const stopped = await stopDeploymentReplicas(options);
      expect(stopped.complete).toBe(true);
      expect(stopped.replicas[0]!.state).toMatchObject({ by: "live-fixture" });
      const refused = await mutate();
      const elapsed = Math.ceil(performance.now() - started);
      expect(refused).toEqual({ status: 409, body: { error: "activation_conflict" } });
      console.log("STOP_TO_REFUSAL_SCOPE=control_fixture_activate_409_not_studio_http_503");
      console.log(`STOP_TO_REFUSAL_MS=${elapsed}`);
      expect(elapsed).toBeLessThan(5_000);
      expect((await resumeDeploymentReplicas(options)).complete).toBe(true);
      expect((await mutate()).status).toBe(200);
    } finally {
      await teardownLocalDocker({ projectRoot: root, name, prefix, docker }).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  }, 900_000);
});
