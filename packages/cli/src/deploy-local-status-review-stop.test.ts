import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LABELS } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

// A stop that start must confirm (an emergency stop, another actor's, or a runtime stop that cannot be read) leads status's first
// line. No printed start command carries --yes for it: each says that start asks for --yes, so a pasted start stops at that
// confirmation and the stop is reviewed first. Real record, status producer and CLI; only the Docker daemon and HTTP responses
// are scripted.
const docker = vi.hoisted(() => vi.fn<(argv: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>>());
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, localDockerStatus: (input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }) };
});
const id = "a".repeat(64), port = 43123;
const emergency = { at: "2026-11-19T10:00:00.000Z", by: "token", reason: "incident 42", cancelInFlight: true };
const own = { at: "2026-11-19T11:00:00.000Z", by: "omega deploy", reason: "nightly maintenance", cancelInFlight: false };
let root: string, boundPort: number, endpoint: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-status-review-")); boundPort = port; endpoint = "unix:///var/run/docker.sock"; });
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
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["status", "--local-docker", "--project", root, "--name", "sample", ...(json ? ["--json"] : [])],
    { print: line => { out.push(line); }, printError: line => { err.push(line); }, env: {} });
  for (const line of err) expect(line).toMatch(/^warning: runtime stop state could not be read: /u); // the unread-stop warning only
  return { code, text: out.join("\n") };
}
const START = () => `omega deploy start --local-docker --project ${root} --name sample`, ASKS = "start asks for --yes to clear this stop";
const firstLine = async () => (await status()).text.split("\n")[0];

it("an emergency stop's headline names it, its time and actor, and its resume command says start asks for --yes", async () => {
  plant(emergency);
  expect(await firstLine()).toBe(`sample: emergency stop at ${emergency.at} by the deployment token (Studio or the API) (new runs refused); review it, then resume with: ${START()} (${ASKS})`);
});
it("another actor's plain stop leads with that actor, and its resume command carries no --yes", async () => {
  plant({ ...own, by: "on-call" });
  expect(await firstLine()).toBe(`sample: stopped at ${own.at} by on-call (new runs refused); review it, then resume with: ${START()} (${ASKS})`);
});
it("an emergency stop held under the CLI's own recorded stop still leads, with its own time", async () => {
  plant(emergency, own);
  expect(await firstLine()).toBe(`sample: emergency stop at ${emergency.at} by the deployment token (Studio or the API) (new runs refused); review it, then resume with: ${START()} (${ASKS})`);
});
it("no printed start command of an emergency-stopped deployment carries --yes", async () => {
  plant(emergency, own);
  const starts = (await status()).text.split("\n").flatMap((line) => line.match(/omega deploy start [^()]*/gu) ?? []);
  expect(starts.length).toBeGreaterThan(0);
  for (const command of starts) expect(command.trim()).not.toMatch(/--yes/u);
});
it("a recorded plain stop whose runtime stop cannot be read says start asks for --yes, with no --yes on the command", async () => {
  plant("unreadable", own);
  expect(await firstLine()).toBe(`sample: stopped at ${own.at} (recorded stop; live admission unknown); start it with: ${START()} (${ASKS})`);
});
it("the CLI's own plain stop keeps its plain start command, with no --yes", async () => {
  plant({ ...own, by: "revision-control:omega deploy" }, own);
  expect(await firstLine()).toBe(`sample: stopped at ${own.at} (new runs refused); start it with: ${START()}`);
});
it("an emergency stop's own lines say cancellation was requested and where its outcome is, each at most 120 characters", async () => {
  plant(emergency);
  const lines = (await status()).text.split("\n");
  const at = lines.indexOf(`  stopped at ${emergency.at} by the deployment token (Studio or the API): incident 42`);
  expect(at).toBeGreaterThan(0);
  expect(lines.slice(at + 1, at + 4)).toEqual(["    emergency stop: in-flight runs were asked to cancel",
    "    the stop's receipt in Studio's audit log gives the outcome once that pass ends", "    review this stop before resuming (start requires --yes)"]);
  for (const line of lines.slice(at, at + 4)) expect(line.length).toBeLessThanOrEqual(120);
});
it("start's refusal of an emergency stop names its actor once", async () => {
  plant(null, emergency);
  const err: string[] = [];
  const code = await deployCommand(["start", "--local-docker", "--project", root, "--name", "sample"], { print: () => undefined, printError: (line) => { err.push(line); }, env: {} })
    .catch((error: unknown) => { err.push(error instanceof Error ? error.message : String(error)); return 2; });
  expect(code).toBe(2);
  const refusal = err.join("\n");
  expect(refusal).toContain(`sample was stopped at ${emergency.at} by the deployment token (Studio or the API): incident 42. That was an emergency stop.`);
  expect(refusal.match(/\btoken\b/gu)).toHaveLength(1);
});
it("start's refusal of an emergency stop ends with where to check it and the exact start command that confirms it", async () => {
  plant(null, emergency);
  const err: string[] = [];
  await deployCommand(["start", "--local-docker", "--project", root, "--name", "sample"], { print: () => undefined, printError: (line) => { err.push(line); }, env: {} })
    .catch((error: unknown) => { err.push(error instanceof Error ? error.message : String(error)); return 2; });
  expect(err.join("\n")).toMatch(new RegExp(`That was an emergency stop\\. Start clears that stop and serves the deployment again; check its receipt in Studio's audit log, then confirm with: ${START().replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")} --yes$`, "u"));
});
it("start's refusal of another actor's stop ends with the exact start command that confirms it", async () => {
  plant(null, { ...own, by: "on-call" });
  const err: string[] = [];
  await deployCommand(["start", "--local-docker", "--project", root, "--name", "sample"], { print: () => undefined, printError: (line) => { err.push(line); }, env: {} })
    .catch((error: unknown) => { err.push(error instanceof Error ? error.message : String(error)); return 2; });
  expect(err.join("\n").endsWith(`That stop was made by another actor than omega deploy. Start clears that stop and serves the deployment again; review it with whoever made it, then confirm with: ${START()} --yes`)).toBe(true);
});
