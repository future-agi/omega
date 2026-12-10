// Round 11 (group D): a local deploy, and status, print less. A deploy's text names no "Declared native entry" lines; its curl line is
// one plain command (no bash process substitution); the lines naming the images it removed sit inside its summary, a failed revision's
// included; a deploy that replaced a live revision prints a short summary ending with the revisions a rollback can serve. status's
// Secrets row is the names and one hint, an older release failure is not told once a later revision went live after the one that
// recovered from it, and the release command block is not nested under "Last change". The deployer is a synthetic seam and the record a
// synthetic file; nothing here talks to Docker.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { localSecretsValue } from "./deploy-local-management.js";
import { nextStepLines, releaseStatusLines } from "./deploy-release.js";

const seam = vi.hoisted(() => ({ deploy: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  deployLocalDocker: seam.deploy, revisionNamesProvenHere: seam.proven
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "ux";
let root = "", base = "";

type Entry = Record<string, unknown> & { revision: number };
const entry = (revision: number, extra: object = {}): Entry => ({ revision, image: `omega-deploy-ux:r${revision}`, container: `omega-deploy-ux-r${revision}`,
  bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: `2026-11-${String(revision).padStart(2, "0")}T00:00:00.000Z`, status: "replaced",
  environment: { env: {}, secrets: [] }, ...extra });
function record(revisions: Entry[], current: number) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 18699, volume: "omega-deploy-ux-data", studio: false, current,
    revisions: revisions.map((item) => item.revision === current ? { ...item, status: "live" } : item) };
}
function recordFile(): string { return path.join(root, ".omega", "deploy", "local", NAME, "deployment.json"); }
function writeRecord(value: object): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true });
  writeFileSync(recordFile(), JSON.stringify(value));
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
function project(): string {
  const directory = path.join(root, "project");
  cpSync(FIXTURE, directory, { recursive: true });
  root = directory;
  return directory;
}
const tokenFile = () => path.join(path.dirname(recordFile()), "token");
/** The deployer commits `revision` live (replacing `previous`), marking `removed` imageRemoved. */
function deployMarking(revision: number, previous: number | null, removed: number[] = []) {
  seam.deploy.mockImplementation(async () => {
    let before: ReturnType<typeof record> | undefined;
    try { before = JSON.parse(readFileSync(recordFile(), "utf8")) as ReturnType<typeof record>; } catch { before = undefined; }
    const next = { ...(before ?? record([], revision)), current: revision, revisions: [...(before?.revisions ?? []).map((item) => ({ ...item,
      status: item.status === "live" ? "replaced" : item.status, ...(removed.includes(item.revision) ? { imageRemoved: true } : {}) })), { ...entry(revision), status: "live" }] };
    writeRecord(next);
    return { name: NAME, revision, previousRevision: previous, url: "http://127.0.0.1:18699", tokenFile: tokenFile(), studioUrl: "http://127.0.0.1:18699/",
      container: `omega-deploy-ux-r${revision}`, image: `omega-deploy-ux:r${revision}`, volume: "omega-deploy-ux-data",
      entries: [{ id: "greet", status: "ready" }], bundle: { files: 4, sha256: "0".repeat(64), excluded: [] } };
  });
}
async function deploy(dir: string, json = false) {
  const run = capture();
  expect(await deployCommand(["--local-docker", "--project", dir, "--name", NAME, ...(json ? ["--json"] : [])], run.io)).toBe(0);
  return run;
}

beforeEach(() => {
  root = base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r11-d-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(base, { recursive: true, force: true }); });

describe("a local deploy's text output", () => {
  it("R11-D-NO-ENTRY-LINES: a local deploy prints no \"Declared native entry\" line", async () => {
    const dir = project();
    deployMarking(1, null);
    const run = await deploy(dir);
    expect(run.all()).not.toContain("Declared native entry");
    expect(run.out).toContain("Deploying ux to local Docker");
  });

  it("R11-D-CURL: the Next steps curl line is one plain command: the token file read by $(cat ...), no process substitution", async () => {
    const dir = project();
    deployMarking(1, null);
    const run = await deploy(dir);
    const curl = run.out.find((line) => line.trim().includes("| curl -H @- "));
    expect(curl).toBe(`    printf 'Authorization: Bearer %s\\n' "$(cat ${tokenFile()})" | curl -H @- http://127.0.0.1:18699/health`);
    expect(run.all()).not.toContain("<(");
    // A token path with a space or a quote is quoted for the shell inside the $(cat ...).
    expect(nextStepLines({ name: NAME, url: "http://127.0.0.1:1", tokenFile: "/tmp/a b/it's/token" })[1])
      .toBe(`    printf 'Authorization: Bearer %s\\n' "$(cat '/tmp/a b/it'\\''s/token')" | curl -H @- http://127.0.0.1:1/health`);
  });

  it("R11-D-FIRST: the first deploy keeps the full block (Token file, Studio, Next steps)", async () => {
    const dir = project();
    deployMarking(1, null);
    const run = await deploy(dir);
    expect(run.out).toContain("Deployed ux revision 1 to local Docker");
    expect(run.all()).toContain("Token file");
    expect(run.all()).toContain("Open in Studio");
    expect(run.out).toContain("  Next steps");
  });

  it("R11-D-REPEAT: a deploy that replaced a live revision prints a short summary with the revisions a rollback can serve", async () => {
    const dir = project();
    writeRecord(record([entry(1, { imageRemoved: true }), entry(2), entry(3, { status: "failed", failure: "release command exit 3" }), entry(4), entry(5), entry(6)], 6));
    deployMarking(7, 6);
    const run = await deploy(dir);
    expect(run.out[run.out.indexOf("Deployed ux revision 7 to local Docker (replaced revision 6)") + 1]).toMatch(/^ {2}URL {2,}http:\/\/127\.0\.0\.1:18699$/u);
    // The same set and order the rollback refusal's "Valid rollback targets" names: not failed, not image removed, not the live one.
    expect(run.out.some((line) => /^ {2}Rollback targets {2,}r2, r4, r5, r6$/u.test(line))).toBe(true);
    expect(run.all()).not.toContain("Token file");
    expect(run.all()).not.toContain("Next steps");
  });

  it("R11-D-REPEAT-JSON: --json prints the deployment object unchanged", async () => {
    const dir = project();
    writeRecord(record([entry(1), entry(2)], 2));
    deployMarking(3, 2);
    const run = await deploy(dir, true);
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0]!)).toMatchObject({ revision: 3, previousRevision: 2, tokenFile: tokenFile() });
  });

  it("R11-D-REMOVED-INDENTED: the removed-image lines sit inside the summary, and a failed revision's removed image is named", async () => {
    const dir = project();
    writeRecord(record([entry(1, { imageRemoved: true }), entry(2), entry(3), entry(4), entry(5, { status: "failed", failure: "release command exit 3" }), entry(6)], 6));
    deployMarking(7, 6, [2, 3, 5]);
    const run = await deploy(dir);
    expect(run.out).toContain("  Removed the images of r2, r3 (the 5 most recent distinct images are kept); they cannot be rolled back to.");
    expect(run.out).toContain("  Removed the image of failed revision r5.");
    expect(run.out.filter((line) => line.startsWith("Removed"))).toEqual([]);
    expect(run.all()).not.toMatch(/\bno longer\b/iu);
  });
});

describe("deploy status --local-docker rows", () => {
  it("R11-D-SECRETS-ROW: the Secrets row is the names and one short hint", () => {
    expect(localSecretsValue({ names: ["API_KEY", "DB_PASSWORD"], withheld: false }, { projectRoot: root, name: NAME, prefix: "omega-deploy" })).toBe("API_KEY, DB_PASSWORD (no kept values; pass --secret for each on the next deploy)");
    expect(localSecretsValue({ names: ["API_KEY"], withheld: false }, { projectRoot: root, name: NAME, prefix: "omega-deploy" })).toBe("API_KEY (no kept values; pass --secret for each on the next deploy)");
  });

  const release = { command: "echo ok", timeoutS: 100, recordedAt: "2026-11-20T08:30:00.000Z" };
  const revision = (n: number, status: string, failure?: string) => ({ revision: n, status, createdAt: `2026-11-${String(n).padStart(2, "0")}T00:00:00.000Z`,
    ...(failure === undefined ? {} : { failure }) });

  it("R11-D-NO-STALE-EARLIER: an older release failure is not told once a later revision went live after the one that followed it", () => {
    const lines = releaseStatusLines({ revisions: [revision(5, "failed", "release command exit 3"), revision(6, "replaced"),
      revision(7, "failed", "release command timed out"), revision(8, "replaced"), revision(9, "live")], release } as never, NAME);
    expect(lines.join("\n")).not.toContain("Earlier:");
    expect(lines.join("\n")).not.toContain("Last change:");
    expect(lines[0]).toBe("  Release command");
  });

  it("R11-D-RELEASE-NOT-NESTED: the release command block is not under \"Last change\"", () => {
    const lines = releaseStatusLines({ revisions: [revision(5, "failed", "release command exit 3"), revision(6, "live")], release } as never, NAME);
    const change = lines.findIndex((line) => line.startsWith("Last change:"));
    expect(change).toBeGreaterThanOrEqual(0);
    expect(lines[change + 1]).toBe("  Earlier: r5 failed in the release command (exit 3)");
    expect(lines.indexOf("  Release command")).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf("  Release command")).toBeLessThan(change);
  });
});
