import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deployCommand } from "./deploy-command.js";

// A start or stop of a managed deployment whose last redeploy did not settle (its record holds the cutover or boot reservation that
// redeploy left): the real deployer refuses before any Docker call, and the CLI says that the redeploy did not settle and which deploy
// settles it. Nothing is written to the record.
let root: string;
const runtime = { deploymentId: "sample", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const receipt = { runtime, phase: "active", operationId: "bootstrap-boot-one", committedAdmissionGeneration: 1 };
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
function plant(extra: Record<string, unknown>): string {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "deployment.json");
  writeFileSync(file, JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123, volume: "omega-deploy-sample-data",
    studio: false, current: 1, stopped: { at: "2026-11-25T10:00:00.000Z", by: "omega deploy", cancelInFlight: false },
    revisions: [{ revision: 1, status: "live", image: "omega-deploy-sample:r1", container: "omega-deploy-sample-r1", createdAt: "2026-01-01T00:00:00Z",
      bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) }, { revision: 2, status: "failed", image: "omega-deploy-sample:r2", container: "omega-deploy-sample-r2",
      createdAt: "2026-01-02T00:00:00Z", bundleSha256: "d".repeat(64), contentSha256: "e".repeat(64) }],
    managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt }, ...extra }));
  return file;
}
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-local-start-unsettled-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const cutover = { operationId: "op-two", runtime: { deploymentId: "sample", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" }, expectedAdmissionGeneration: 1,
  phase: "reserved", expectedRecordGeneration: 4, candidateContainerId: "f".repeat(64), candidatePort: 32823, controlUrl: "http://127.0.0.1:8791",
  previous: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt } };

for (const verb of ["start", "stop"] as const) {
  it(`START-UNSETTLED a ${verb} after a redeploy that did not settle says so, names the revision held, and the deploy that settles it`, async () => {
    const file = plant({ pendingCutover: cutover }), before = readFileSync(file, "utf8");
    const out = capture();
    const code = await deployCommand([verb, "--local-docker", "--project", root, "--name", "sample", "--yes"], out.io);
    expect(code).toBe(1);
    expect(out.err.join("\n")).toBe(`Cannot ${verb} sample: its last redeploy did not settle (revision 2 is held for reconciliation); nothing changed. ` +
      `Deploy again, which settles it first: omega deploy --local-docker --project ${root} --name sample`);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
}

it("CONTROL: a record that does not settle for another reason keeps the deployer's own refusal and its hint", async () => {
  plant({ current: 2 });
  const out = capture();
  const code = await deployCommand(["start", "--local-docker", "--project", root, "--name", "sample", "--yes"], out.io);
  expect(code).toBe(1);
  expect(out.err.join("\n")).toBe("A settled managed deployment is required for stop/resume. Deploy with omega deploy --local-docker, or check --project, --name and --revision.");
});
