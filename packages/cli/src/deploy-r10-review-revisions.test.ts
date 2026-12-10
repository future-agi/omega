// Round 10 review follow-ups (RED first): CHANGE names recorded secrets only for a revision proven written on this machine and only
// names mayBePrinted lets through; a scale revision also names the settings and secrets it changed.
// Round 10 (group B) harness: `omega deploy revisions --local-docker` names the revision that made a re-tagged image (an env set or scale chain
// resolves to the deploy that built it) and what each revision changed, by name only; a deploy says which revisions just lost their
// image under the keep-5 policy. The deployer is a synthetic seam and the record a synthetic file; nothing here talks to Docker.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ revisions: vi.fn(), deploy: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  localDockerRevisions: seam.revisions, deployLocalDocker: seam.deploy, revisionNamesProvenHere: seam.proven
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "ux";
// Setting values that must never be printed: each is distinctive so a leak is found by substring.
const VALUE_A = "value-info-q7", VALUE_B = "value-debug-z9", VALUE_C = "value-feature-k3", VALUE_D = "value-new-p5";
let root = "", base = "";

type Entry = Record<string, unknown> & { revision: number };
const entry = (revision: number, extra: object = {}): Entry => ({ revision, image: `omega-deploy-ux:r${revision}`, container: `omega-deploy-ux-r${revision}`,
  bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: `2026-11-0${Math.min(revision, 9)}T00:00:00.000Z`, status: "replaced",
  environment: { env: { LOG_LEVEL: VALUE_A }, secrets: [] }, ...extra });
function record(revisions: Entry[], current: number) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 18699, volume: "omega-deploy-ux-data", studio: false, current,
    revisions: revisions.map((item) => item.revision === current ? { ...item, status: "live" } : item) };
}
function recordFile(): string { return path.join(root, ".omega", "deploy", "local", NAME, "deployment.json"); }
function writeRecord(value: object): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true });
  writeFileSync(recordFile(), JSON.stringify(value));
}
/** What localDockerRevisions returns for a record (its view, newest first). */
function views(value: ReturnType<typeof record>) {
  return [...value.revisions].sort((a, b) => b.revision - a.revision).map((item) => ({
    revision: item.revision, status: item.status, current: item.revision === value.current, image: item.image, container: item.container,
    createdAt: item.createdAt, bundleSha256: item.bundleSha256, source: "build",
    ...(typeof item.failure === "string" ? { failure: item.failure } : {}), ...(item.imageRemoved === true ? { imageRemoved: true } : {}),
    ...(typeof item.imageOf === "number" ? { imageOf: item.imageOf, change: item.change } : {}),
    ...(typeof item.rolledBackAt === "string" ? { rolledBackAt: item.rolledBackAt, ...(typeof item.rolledBackFrom === "number" ? { rolledBackFrom: item.rolledBackFrom } : {}) } : {})
  }));
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
const cells = (line: string) => line.trim().replace(/^\* /u, "").split(/ {2,}/u);
beforeEach(() => {
  root = base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r10-review-revisions-")));
  for (const fn of Object.values(seam)) fn.mockReset();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(base, { recursive: true, force: true }); });

// r1 built; r2 env set FEATURE; r3 env set LOG_LEVEL (new value) and env unset FEATURE; r4 scale --memory 768m; r5 built; r6 an env set with
// a new setting and a secret that failed in its release command; r7 an env unset whose source revision is not in the record.
const CHAIN = record([
  entry(1),
  entry(2, { imageOf: 1, change: "env", environment: { env: { FEATURE: VALUE_C, LOG_LEVEL: VALUE_A }, secrets: [] }, envSetSettings: ["FEATURE"] }),
  entry(3, { imageOf: 2, change: "env", environment: { env: { LOG_LEVEL: VALUE_B }, secrets: [] }, envSetSettings: ["LOG_LEVEL"] }),
  entry(4, { imageOf: 3, change: "scale", environment: { env: { LOG_LEVEL: VALUE_B }, secrets: [] }, resources: { memory: "768m" }, envSetSettings: ["LOG_LEVEL"] }),
  entry(5, { environment: { env: { LOG_LEVEL: VALUE_B }, secrets: [] } }),
  entry(6, { imageOf: 5, change: "env", status: "failed", failure: "release command exit 3",
    environment: { env: { LOG_LEVEL: VALUE_B, NEW_FLAG: VALUE_D }, secrets: ["API_KEY"] } }),
  entry(8, { imageOf: 7, change: "env", environment: { env: {}, secrets: [] } })
], 5);

async function revisionsRun(value = CHAIN, json = false) {
  writeRecord(value);
  seam.revisions.mockResolvedValue(views(value));
  const run = capture();
  expect(await deployCommand(["revisions", "--local-docker", "--project", root, "--name", NAME, ...(json ? ["--json"] : [])], run.io)).toBe(0);
  return run;
}
const rowOf = (run: ReturnType<typeof capture>, revision: number) => cells(run.out.find((line) => cells(line)[0] === `r${revision}`)!);

const SECRETS = record([
  entry(1),
  entry(2, { imageOf: 1, change: "env", environment: { env: { LOG_LEVEL: VALUE_A }, secrets: ["STRIPE_KEY"] } }),
  entry(3, { imageOf: 2, change: "env", environment: { env: { LOG_LEVEL: VALUE_A }, secrets: ["STRIPE_KEY", "NODE_OPTIONS"] } }),
  entry(4, { imageOf: 3, change: "scale", environment: { env: { LOG_LEVEL: VALUE_A, X: VALUE_D }, secrets: ["STRIPE_KEY", "NODE_OPTIONS"] }, resources: { memory: "1g" } }),
  entry(5, { imageOf: 4, change: "scale", environment: { env: { LOG_LEVEL: VALUE_A, X: VALUE_D }, secrets: ["STRIPE_KEY", "NODE_OPTIONS", "API_KEY"] }, resources: { memory: "1g" } })
], 5);

describe("review follow-ups: CHANGE and recorded secret names", () => {
  it("R10R-CHANGE-UNPROVEN: a revision not proven written on this machine names no recorded secret", async () => {
    seam.proven.mockResolvedValue(false);
    const run = await revisionsRun(SECRETS);
    expect(rowOf(run, 2)[5]).toBe("secrets changed (names not shown)");
    expect(run.all()).not.toContain("STRIPE_KEY");
  });

  it("R10R-CHANGE-DENIED: a proven revision names only secrets mayBePrinted lets through", async () => {
    seam.proven.mockResolvedValue(true);
    const run = await revisionsRun(SECRETS);
    expect(rowOf(run, 2)[5]).toBe("secret added: STRIPE_KEY");
    expect(run.all()).not.toContain("NODE_OPTIONS");
  });

  it("R10R-CHANGE-SCALE-ENV: a scale revision also names the settings and secrets it changed", async () => {
    seam.proven.mockResolvedValue(true);
    const run = await revisionsRun(SECRETS);
    expect(rowOf(run, 4)[5]).toBe("scale: memory 1g; env set: X");
    expect(rowOf(run, 5)[5]).toBe("scale; secret added: API_KEY");
    expect(run.all()).not.toContain(VALUE_D);
  });
});
