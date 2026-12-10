// Round 9 review follow-ups: a confirmation never echoes a secret value even when another --secret is missing, a pasted
// 'NAME=<value>' placeholder is refused (exit 2) before anything changes, and the recorded-command line after a failed release
// command says which deploy runs it. The deployer is a synthetic seam; nothing here talks to Docker.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ change: vi.fn(), scale: vi.fn(), status: vi.fn(), teardown: vi.fn(), preview: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  changeLocalDockerEnv: seam.change, scaleLocalDocker: seam.scale, localDockerStatus: seam.status,
  teardownLocalDocker: seam.teardown, previewTeardownLocalDocker: seam.preview, revisionNamesProvenHere: seam.proven
}));

const SECRET = "s3cr3t-value-never-printed";
let root = "";
const revision = (n: number, extra: object = {}) => ({ revision: n, image: `omega-deploy-sample:r${n}`, container: `omega-deploy-sample-r${n}`, bundleSha256: "b".repeat(64),
  contentSha256: "c".repeat(64), createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced",
  environment: { env: { LOG_LEVEL: "debug", FEATURE: "on" }, secrets: [] }, ...extra });
function record(extra: object = {}, first: object = {}) {
  return { schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123, volume: "omega-deploy-sample-data", studio: false, current: 2,
    revisions: [revision(1, first), revision(2)], ...extra };
}
function writeRecord(value: object = record()) {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(value));
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r9-confirm-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
  writeRecord();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
const scope = () => ["--local-docker", "--project", root, "--name", "sample"];
const pasted = (verb: string, args: string) => `omega deploy ${verb} --local-docker --project ${root} --name sample ${args}`;


describe("round 9 review follow-ups", () => {
  it("R9-REVIEW-MASK-MISSING: a setting holding a secret's value is masked even when another --secret is not set in this shell", async () => {
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["env", "set", ...scope(), `COPY=${SECRET}`, "--secret", "API_KEY", "--secret", "MISSING_ONE"], run.io)).toBe(2);
    expect(run.all()).not.toContain(SECRET);
    expect(run.err.join("\n")).toContain("'COPY=<value>'");
    expect(seam.change).not.toHaveBeenCalled();
  });

  it("R9-REVIEW-PLACEHOLDER: env set with an unfilled NAME=<value> is refused with exit 2 and changes nothing", async () => {
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["env", "set", ...scope(), "COPY=<value>", "--secret", "API_KEY", "--yes"], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("COPY=<value> is an unfilled placeholder");
    expect(run.err.join("\n")).toContain("nothing was changed");
    expect(seam.change).not.toHaveBeenCalled();
  });
});
