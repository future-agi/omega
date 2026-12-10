// `omega deploy status --local-docker` for a managed deployment whose record is behind its run-store volume. The record is the
// one a failed same-port restore leaves (packages/agent-server/src/deploy/local-docker-admission-drift.test.ts): no current
// revision, the managed receipt and admission generation of the boot before the restore, while the restore's boots
// committed later generations on the volume. A plain deploy from here bootstraps at the record's stale generation and fails.
// Scripted Docker only: every container, volume and image read answers "No such ...", and no volume store is read.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ status: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  localDockerStatus: local.status
}));
const ID = (n: number) => n.toString(16).padStart(64, "0");
const revision = (n: number, status: string) => ({ revision: n, image: `omega-deploy-sample:r${n}`, container: `omega-deploy-sample-r${n}`,
  bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: "2026-01-01T00:00:00Z", status, environment: { env: {}, secrets: [] } });
const RECORD = { schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123, volume: "omega-deploy-sample-data", studio: false,
  current: null, revisions: [revision(1, "replaced"), revision(2, "live")],
  admission: { generation: 2, volumeCreatedAt: "2026-01-01T00:00:00Z" },
  managed: { containerId: ID(3), controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "bootstrap-boot-6",
    runtime: { deploymentId: "sample", revision: 2, runtimeId: `runtime-${ID(3)}`, incarnation: "boot-6" }, committedAdmissionGeneration: 2 } },
  generation: 15 };
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-local-status-drift-"));
  local.status.mockReset();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("local status of a managed deployment whose record is behind its volume names the next step that works, not deploy it again", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(RECORD));
  const docker = vi.fn(async (argv: readonly string[]) => ({ code: 1, stdout: "", stderr: `Error: No such object: ${argv.at(-1)}` }));
  local.status.mockImplementation((input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }));
  const out: string[] = [], err: string[] = [];
  await deployCommand(["status", "--local-docker", "--project", root, "--name", "sample"],
    { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} });
  const printed = [...out, ...err].join("\n");
  expect(printed).not.toMatch(/Deploy it again/i);
  expect(printed).toMatch(/omega deploy /);
});
