import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

// The real status producer (localDockerStatus) reads a record this test plants in a fresh project directory, with a fake Docker that
// answers every container inspect as Docker does for a container it does not hold: exit 1, "No such container".
const local = vi.hoisted(() => ({ status: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, localDockerStatus: local.status, revisionNamesProvenHere: async () => false };
});

const at = "2026-11-25T10:00:00.000Z";
let root: string;
let containerHeld = false;
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
/** A record planted by the test (as a copied or hand-written one would be): live revision 2, its container named, plus `extra`. */
function plant(extra: Record<string, unknown>) {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy",
    port: 43123, volume: "omega-deploy-sample-data", studio: false, current: 2,
    revisions: [{ revision: 2, status: "live", image: "example/recorded:2", container: "omega-deploy-sample-r2",
      createdAt: "2026-01-01T00:00:00Z", bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) }], ...extra }));
}
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-local-status-missing-"));
  containerHeld = false;
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const docker = vi.fn(async (argv: readonly string[]) => containerHeld
    ? { code: 0, stdout: argv.includes("{{.State.Status}}") ? "exited" : "", stderr: "" }
    : { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${String(argv.at(-1))}` });
  local.status.mockReset();
  local.status.mockImplementation((input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }));
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no fetch in this test"));
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
const run = async (json = false) => {
  const out = capture();
  const code = await deployCommand(["status", "--local-docker", "--project", root, "--name", "sample", ...(json ? ["--json"] : [])], out.io);
  expect(out.err).toEqual([]);
  return { code, out: out.out };
};
const redeploy = () => `redeploy with: omega deploy --local-docker --project ${root} --name sample` +
  ` (it comes back stopped; then start it with: omega deploy start --local-docker --project ${root} --name sample)`;

it("local status of a stopped deployment whose live container is missing says both, and points at a redeploy, exiting 3", async () => {
  plant({ stopped: { at, by: "omega deploy", cancelInFlight: false } });
  const text = await run(), json = await run(true);
  expect((JSON.parse(json.out[0]!) as { state: string }).state).toBe("missing");
  expect(text.out[0]).toBe(`sample: stopped at ${at}, but its container is missing; ${redeploy()}`);
  expect(text.out.join("\n")).not.toMatch(/new runs refused/);
  // A missing container exits 3, as start and stop do for it: apart from 1, a stopped deployment whose container Docker holds.
  expect(text.code).toBe(3);
  expect(json.code).toBe(3);
});

it("local status of a stopped deployment whose live container is missing, with an unconfirmed stop or start, says all of it", async () => {
  for (const op of ["stop", "resume"]) {
    plant({ stopped: { at, by: "omega deploy", cancelInFlight: false }, pendingDelivery: { op, at } });
    const text = await run();
    expect(text.out[0], op).toBe(`sample: stopped at ${at}, but its container is missing and the last stop or start was not confirmed; run it again: ` +
      `omega deploy stop --local-docker --project ${root} --name sample --yes`);
    expect(text.code, op).toBe(3);
  }
});

it("a planted stopped time that is not a timestamp is left out of the missing-container headline", async () => {
  plant({ stopped: { at: "\u001b[31mnot a time", by: "\u001b]0;evil\u0007", cancelInFlight: false } });
  const text = await run();
  // Its actor is not omega deploy, so the start after the redeploy needs --yes: the printed one says so and carries none.
  expect(text.out[0]).toBe(`sample: stopped, but its container is missing; ${redeploy().replace(/\)$/u, ", which asks for --yes to clear this stop)")}`);
  expect(text.out.join("\n")).not.toMatch(/evil|not a time|\u001b/);
  expect(text.code).toBe(3);
});

it("CONTROL: a stopped deployment whose container Docker holds keeps the stopped headline", async () => {
  containerHeld = true;
  plant({ stopped: { at, by: "omega deploy", cancelInFlight: false } });
  const text = await run();
  expect(text.out[0]).toBe(`sample: stopped at ${at} (new runs refused); start it with: omega deploy start --local-docker --project ${root} --name sample`);
  expect(text.code).toBe(1);
});
it("the Revisions line of a stopped deployment whose live container is missing says it is recorded live but missing", async () => {
  plant({ stopped: { at, by: "omega deploy", cancelInFlight: false } });
  const lines = (await run()).out.join("\n").split("\n");
  expect(lines.find((line) => line.trimStart().startsWith("Revisions"))?.trim())
    .toBe("Revisions  r2 recorded live, but its container omega-deploy-sample-r2 is missing (redeploy as above)");
  expect(lines.join("\n")).not.toMatch(/\br2 live\b/u);
});
it("the Revisions line of a running deployment whose live container is missing gives the redeploy command itself", async () => {
  plant({});
  const lines = (await run()).out.join("\n").split("\n");
  expect(lines.find((line) => line.trimStart().startsWith("Revisions"))?.trim())
    .toBe(`Revisions  r2 recorded live, but its container omega-deploy-sample-r2 is missing (redeploy with: omega deploy --local-docker --project ${root} --name sample)`);
});

it("STATUS-MISSING-EXIT-3 a running deployment whose live container is missing exits 3, text and --json, and one Docker holds exits 1", async () => {
  plant({});
  const text = await run(), json = await run(true);
  expect(text.code).toBe(3);
  expect(json.code).toBe(3);
  containerHeld = true;
  expect((await run()).code).toBe(1);
});

it("STATUS-MISSING-YES-NOTE a managed stopped deployment whose container is missing: the start in the headline carries the --yes note --json's startNeedsYes gives", async () => {
  const runtime = { deploymentId: "sample", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
  plant({ stopped: { at, by: "omega deploy", cancelInFlight: false },
    managed: { containerId: "d".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt: { runtime, phase: "active", operationId: "bootstrap-boot-two", committedAdmissionGeneration: 2 } } });
  const out = capture();
  const code = await deployCommand(["status", "--local-docker", "--project", root, "--name", "sample"], out.io);
  const json = await run(true);
  expect((JSON.parse(json.out[0]!) as { stop: { startNeedsYes: boolean } }).stop.startNeedsYes).toBe(true);
  expect(out.out[0]).toBe(`sample: stopped at ${at}, but its container is missing; ${redeploy().replace(/\)$/u, ", which asks for --yes to clear this stop)")}`);
  expect(code).toBe(3);
});
