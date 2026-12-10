// Round 10 (group B): `omega deploy revisions --local-docker` names the revision that made a re-tagged image (an env set or scale chain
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
  root = base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r10-revisions-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  // Every revision here is proven written on this machine, so CHANGE may name its printable secrets (round 10 review follow-up).
  seam.proven.mockResolvedValue(true);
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

describe("revisions --local-docker: where a re-tagged image came from, and what each revision changed", () => {
  it("R10-CHAIN: a re-tag chain (r4 -> r3 -> r2 -> r1) resolves to the revision that built the image, never \"= r3's image\"", async () => {
    const run = await revisionsRun();
    expect(rowOf(run, 4)[3]).toBe("omega-deploy-ux:r4 (image from r1)");
    expect(rowOf(run, 3)[3]).toBe("omega-deploy-ux:r3 (image from r1)");
    expect(rowOf(run, 2)[3]).toBe("omega-deploy-ux:r2 (image from r1)");
    expect(rowOf(run, 6)[3]).toBe("omega-deploy-ux:r6 (image from r5)");
    expect(rowOf(run, 5)[3]).toBe("omega-deploy-ux:r5");
    expect(rowOf(run, 1)[3]).toBe("omega-deploy-ux:r1");
    expect(run.all()).not.toMatch(/= r\d+'s image/u);
  });

  it("R10-CHAIN-MISSING: a chain whose source is not recorded names the last revision it reaches", async () => {
    const run = await revisionsRun();
    expect(rowOf(run, 8)[3]).toBe("omega-deploy-ux:r8 (image from r7)");
  });

  it("R10-CHANGE: a CHANGE column says what made each revision, settings and secrets by name only", async () => {
    const run = await revisionsRun();
    expect(cells(run.out[0]!)).toEqual(["REV", "STATUS", "DEPLOYED", "IMAGE", "BUNDLE", "CHANGE"]);
    expect(rowOf(run, 1)[5]).toBe("deploy (built)");
    expect(rowOf(run, 2)[5]).toBe("env set: FEATURE");
    expect(rowOf(run, 3)[5]).toBe("env set: LOG_LEVEL; env unset: FEATURE");
    expect(rowOf(run, 4)[5]).toBe("scale: memory 768m");
    expect(rowOf(run, 5)[5]).toBe("deploy (built)");
    expect(rowOf(run, 6)[5]).toBe("env set: NEW_FLAG; secret added: API_KEY");
    // The change is said in CHANGE only: STATUS keeps why a revision failed and no longer repeats "env changed" or "scaled".
    expect(rowOf(run, 6)[1]).toBe("failed (release command exit 3)");
    expect(rowOf(run, 4)[1]).toBe("replaced");
    for (const value of [VALUE_A, VALUE_B, VALUE_C, VALUE_D]) expect(run.all()).not.toContain(value);
  });

  it("R10-CHANGE-UNKNOWN: an env revision whose source is not recorded says only that settings changed", async () => {
    const run = await revisionsRun();
    expect(rowOf(run, 8)[5]).toBe("env set or unset");
  });

  it("R10-LEGEND: the legend reads the new IMAGE notation and the CHANGE column", async () => {
    const run = await revisionsRun();
    // Round 11 (group E): one short line says what "(image from rN)" marks, after the Rollback targets line; CHANGE is a column header.
    const legend = run.out.at(-1)!;
    expect(legend).toContain("\"(image from rN)\"");
    expect(run.out[0]).toContain("CHANGE");
    expect(legend).not.toContain("= rN's image");
  });

  it("R10-JSON: --json prints the view unchanged (no field removed, none of the text cells added)", async () => {
    const run = await revisionsRun(CHAIN, true);
    expect(run.out.map((line) => JSON.parse(line) as unknown)).toEqual(views(CHAIN));
  });
});

describe("a deploy says which revisions just lost their image", () => {
  const PROGRESS = (list: string, one: boolean) => `${list} cannot be rolled back to (${one ? "its image was" : "their images were"} removed; the 5 most recent distinct images are kept)`;
  function project(): string {
    const directory = path.join(root, "project");
    cpSync(FIXTURE, directory, { recursive: true });
    root = directory;
    return directory;
  }
  /** The deployer commits r7 live, marking `removed` imageRemoved, and logs its own progress line for the ones that went live. */
  function deployMarking(removed: number[], failed: number[] = []) {
    seam.deploy.mockImplementation(async (options: { log?: (line: string) => void; projectPath: string }) => {
      const before = JSON.parse(readFileSync(recordFile(), "utf8")) as ReturnType<typeof record>;
      const next = { ...before, current: 7, revisions: [...before.revisions.map((item) => ({ ...item, status: item.status === "live" ? "replaced" : item.status,
        ...([...removed, ...failed].includes(item.revision) ? { imageRemoved: true } : {}) })), { ...entry(7), status: "live" }] };
      writeFileSync(recordFile(), JSON.stringify(next));
      const went = removed.filter((n) => !failed.includes(n));
      if (went.length > 0) options.log?.(PROGRESS(went.length === 1 ? `r${went[0]}` : `${went.slice(0, -1).map((n) => `r${n}`).join(", ")} and r${went.at(-1)}`, went.length === 1));
      return { name: NAME, revision: 7, previousRevision: 6, url: "http://127.0.0.1:18699", tokenFile: path.join(path.dirname(recordFile()), "token"), studioUrl: null,
        container: "omega-deploy-ux-r7", image: "omega-deploy-ux:r7", volume: "omega-deploy-ux-data", entries: [], bundle: { files: 1, sha256: "0".repeat(64), excluded: [] } };
    });
  }
  function start(extra: (n: number) => object = () => ({})) {
    const dir = project();
    writeRecord(record([1, 2, 3, 4, 5, 6].map((n) => entry(n, n === 1 ? { imageRemoved: true, ...extra(n) } : extra(n))), 6));
    return dir;
  }
  async function deploy(dir: string, json = false) {
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", dir, "--name", NAME, ...(json ? ["--json"] : [])], run.io)).toBe(0);
    return run;
  }

  it("R10-PRUNED: names the revisions this deploy removed the image of (not one an earlier deploy did), once", async () => {
    const dir = start();
    deployMarking([1, 2, 3]);
    const run = await deploy(dir);
    expect(run.out).toContain("  Removed the images of r2, r3 (the 5 most recent distinct images are kept); they cannot be rolled back to.");
    expect(run.all().split("cannot be rolled back to")).toHaveLength(2);
    // Inside the summary (indented), after its headline; this deploy replaced r6, so its short summary has no next steps.
    expect(run.out.findIndex((line) => line.startsWith("  Removed the images"))).toBeGreaterThan(run.out.findIndex((line) => line.startsWith("Deployed ux revision 7")));
    expect(run.out).not.toContain("  Next steps");
  });

  it("R10-PRUNED-ONE: one revision reads in the singular", async () => {
    const dir = start();
    deployMarking([2]);
    const run = await deploy(dir);
    expect(run.out).toContain("  Removed the image of r2 (the 5 most recent distinct images are kept); it cannot be rolled back to.");
  });

  it("R10-PRUNED-NONE: nothing removed prints nothing about images; only a failed revision's image is named on its own line", async () => {
    const dir = start((n) => n === 3 ? { status: "failed", failure: "release command exit 3" } : {});
    deployMarking([3], [3]);
    const run = await deploy(dir);
    // Round 11: a failed revision's removed image is named on its own line; none that went live is.
    expect(run.out.filter((line) => line.includes("Removed the image"))).toEqual(["  Removed the image of failed revision r3."]);
    expect(run.all()).not.toContain("cannot be rolled back to");
    deployMarking([]);
    const none = await deploy(dir);
    expect(none.all()).not.toContain("Removed the image");
  });

  it("R10-PRUNED-JSON: --json prints only the deployment object", async () => {
    const dir = start();
    deployMarking([2, 3]);
    const run = await deploy(dir, true);
    expect(run.out).toHaveLength(1);
    expect(run.all()).not.toContain("Removed the image");
  });
});
