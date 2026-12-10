import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LABELS } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

// Real record, status producer and CLI. Only the Docker daemon and HTTP responses are scripted.
const docker = vi.hoisted(() => vi.fn<(argv: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>>());
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, localDockerStatus: (input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }) };
});
const id = "a".repeat(64), port = 43123;
const emergency = { at: "2026-11-19T10:00:00.000Z", by: "token", reason: "incident 42", cancelInFlight: true };
const own = { at: "2026-11-19T11:00:00.000Z", by: "omega deploy", reason: "nightly maintenance", cancelInFlight: false };
let root: string, boundPort: number, endpoint: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-status-stop-")); boundPort = port; endpoint = "unix:///var/run/docker.sock"; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
function plant(runtime: typeof own | null | "unreadable" | ((token: string) => object), recorded?: typeof own, managed = true) {
  const directory = path.join(root, ".omega/deploy/local/sample"), token = randomUUID();
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "token"), token);
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy",
    port, volume: "omega-deploy-sample-data", studio: true, current: 1, stopped: recorded,
    revisions: [{ revision: 1, container: "omega-deploy-sample-r1", image: "omega-deploy-sample:r1", status: "live",
      bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: own.at }],
    ...(managed ? { managed: { containerId: id, controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "bootstrap",
      runtime: { deploymentId: "sample", revision: 1, runtimeId: `runtime-${id}`, incarnation: "boot" }, committedAdmissionGeneration: 1 } } } : {}) }));
  const labels = { [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"), [LABELS.name]: "sample",
    [LABELS.prefix]: "omega-deploy", [LABELS.revision]: "1", [LABELS.managed]: "local-docker" };
  docker.mockImplementation(async (argv) => ({ code: 0, stderr: "", stdout: argv.includes("{{.State.Status}}") ? "running"
    : argv[0] === "context" ? endpoint : argv.includes("port") ? `127.0.0.1:${boundPort}` : argv.some((arg) => arg.includes(".Config.Labels")) ? JSON.stringify({ id, labels }) : "{}" }));
  let stopReads = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === `http://127.0.0.1:${port}/health`) return Response.json({ status: "ok" });
    if (String(url) !== `http://127.0.0.1:${port}/studio/v1/deployment/stop`) throw new Error("unexpected URL");
    stopReads++;
    if (init?.method !== "GET" || new Headers(init.headers).get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
    return runtime === "unreadable" ? new Response(null, { status: 503 }) : Response.json({ stopped: typeof runtime === "function" ? runtime(token) : runtime });
  });
  return () => stopReads;
}
async function status(json = false) {
  const out: string[] = [], err: string[] = [], both: string[] = [];
  const code = await deployCommand(["status", "--local-docker", "--project", root, "--name", "sample", ...(json ? ["--json"] : [])],
    { print: line => { out.push(line); both.push(line); }, printError: line => { err.push(line); both.push(`stderr: ${line}`); }, env: {} });
  // stderr carries only the unread-stop warning (status's text form); --json stdout stays one document.
  for (const line of err) expect(line).toMatch(/^warning: runtime stop state could not be read: /u);
  if (json) expect(err).toEqual([]);
  return { code, text: [...out, ...err].join("\n"), out, err, both };
}
it("reports a Studio emergency stop even with a healthy running container and no recorded stop", async () => {
  plant(emergency);
  const { text, code } = await status();
  for (const part of ["stopped", emergency.at, "by the deployment token (Studio or the API)", "emergency", "--yes"]) expect(text).toContain(part);
  expect(text).not.toMatch(/revision 1 running/); expect(code).toBe(1);
});
it("RUNTIME-STOP-RECORD-POINTER: a stop only the running deployment holds is not pointed at omega deploy events, which lists this machine's record stops", async () => {
  plant(emergency);
  const { text } = await status();
  expect(text).not.toContain("its record event: omega deploy events");
  expect(text).toContain("held by the running deployment's Studio, not in omega deploy events");
});
it("returns the runtime-only stop in JSON, without attributing it to the record", async () => {
  plant(emergency);
  const { text, code } = await status(true), value = JSON.parse(text);
  expect(value.runtimeStop).toEqual({ readable: true, stop: emergency }); expect(value.record.stopped).toBeUndefined(); expect(code).toBe(1);
});
it("does not expose an echoed bearer or arbitrary fields in text or JSON", async () => {
  let bearer = "";
  plant(token => { bearer = token; return { ...emergency, by: `operator ${token}`, reason: token, privateData: "not for display" }; });
  const json = await status(true), text = await status();
  expect(bearer.length).toBeGreaterThan(0);
  for (const reply of [json, text]) {
    expect(reply.text.includes(bearer)).toBe(false); expect(reply.text.includes("not for display")).toBe(false); expect(reply.code).toBe(1);
  }
});
it("masks registered environment credentials in runtime stop JSON as well as text", async () => {
  const opaque = randomUUID(); vi.stubEnv("OMEGA_API_KEY", opaque);
  plant({ ...emergency, reason: `incident ${opaque}` });
  for (const json of [true, false]) expect((await status(json)).text.includes(opaque)).toBe(false);
});
it.each([null, "unreadable"] as const)("distinguishes a recorded stop from live admission (%s)", async runtime => {
  plant(runtime, own); const { text, code } = await status();
  expect(code).toBe(1); expect(text).toContain("stopped"); expect(text).not.toContain("new runs refused");
  expect(text).toContain(runtime === null ? "runtime reports no stop" : "runtime stop state could not be read");
});
it("reports another actor's non-emergency runtime stop", async () => {
  plant({ ...own, by: "on-call" }); const { text, code } = await status();
  expect(text).toMatch(/stopped.*by on-call/); expect(text).not.toMatch(/emergency/); expect(code).toBe(1);
});
it("names distinct recorded and runtime stops but does not repeat the CLI's plain stop", async () => {
  plant(emergency, own); const both = await status();
  expect(both.text).toContain("by omega deploy"); expect(both.text).toContain("by the deployment token (Studio or the API)"); expect(both.code).toBe(1);
  plant({ ...own, by: "revision-control:omega deploy" }, own); const repeat = await status();
  expect(repeat.text.match(/nightly maintenance/g)).toHaveLength(1); expect(repeat.code).toBe(1);
});
it("exits 1 without claiming running when the runtime stop cannot be read", async () => {
  plant("unreadable"); const { text, code } = await status();
  expect(text).toMatch(/runtime stop state could not be read/i); expect(text).not.toContain("running"); expect(code).toBe(1);
  expect(JSON.parse((await status(true)).text).runtimeStop).toEqual({ readable: false });
});
it("does not send a credential to an unverified recorded port", async () => {
  boundPort++; const reads = plant(null); const { text, code } = await status();
  expect(reads()).toBe(0); expect(text).toMatch(/runtime stop state could not be read/i); expect(code).toBe(1);
});
it("treats a remote daemon's loopback binding as unreadable", async () => {
  endpoint = "ssh://docker.invalid"; const reads = plant(null); const { text, code } = await status();
  expect(reads()).toBe(0); expect(text).toMatch(/runtime stop state could not be read/i); expect(code).toBe(1);
});
it.each([true, false])("keeps a healthy unstopped deployment running (managed=%s)", async managed => {
  const reads = plant(null, undefined, managed); const { text, code } = await status();
  expect(text).toContain("revision 1 running, health 200 ok"); expect(code).toBe(0); expect(reads()).toBe(managed ? 1 : 0);
});
it("a recorded stop whose runtime stop cannot be read: the warning names its cause, on stderr, right after the first line", async () => {
  plant("unreadable", own);
  const { both, out } = await status();
  expect(both[1]).toBe("stderr: warning: runtime stop state could not be read: the Docker endpoint is not local, the port is not published on 127.0.0.1, or the deployment did not answer GET /studio/v1/deployment/stop");
  expect(out.some((line) => line.includes("runtime stop state could not be read"))).toBe(false);
});
describe("--json's top-level summary: serving, and the stop status leads with", () => {
  it("a Studio emergency stop on a healthy running container: not serving, a runtime emergency stop that start confirms", async () => {
    plant(emergency);
    const value = JSON.parse((await status(true)).text);
    expect(value.serving).toBe(false);
    expect(value.stop).toEqual({ source: "runtime", at: emergency.at, by: "token", emergency: true, startNeedsYes: true });
    expect(value.state).toBe("running"); // the fields it has always printed stay
  });
  it("a healthy deployment with no stop: serving, and no stop", async () => {
    plant(null);
    const value = JSON.parse((await status(true)).text);
    expect(value.serving).toBe(true);
    expect(value.stop).toBeNull();
  });
  it("omega deploy's own recorded stop with an unreadable runtime stop: the record's stop, and start asks for --yes", async () => {
    plant("unreadable", own);
    const value = JSON.parse((await status(true)).text);
    expect(value.serving).toBe(false);
    expect(value.stop).toEqual({ source: "record", at: own.at, by: "omega deploy", emergency: false, startNeedsYes: true });
  });
  it("an unreadable runtime stop and no recorded stop: source unreadable", async () => {
    plant("unreadable");
    const value = JSON.parse((await status(true)).text);
    expect(value.serving).toBe(false);
    expect(value.stop).toEqual({ source: "unreadable", at: null, by: null, emergency: null, startNeedsYes: true });
  });
});
