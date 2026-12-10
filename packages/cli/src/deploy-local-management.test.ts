import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, managementUsage, parseDeployArgs, type DeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";

// Synthetic fixtures only: retain every real export used by the existing CLI, replacing only the new seams.
const local = vi.hoisted(() => ({ logs: vi.fn(), revisions: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  localDockerLogs: local.logs,
  localDockerRevisions: local.revisions
}));

type Event = { kind: "line"; stream: "stdout" | "stderr"; line: string }
  | { kind: "end"; reason: "complete" | "container stopped" | "no such revision" | "no container" };
const FLAGS = ["--local-docker", "--project", "/synthetic/local-management", "--name", "sample"];
const HISTORY = [
  { revision: 3, status: "failed", current: false, image: "example/app:3", container: "sample-r3", createdAt: "2026-11-03T00:00:00.000Z", bundleSha256: "ab".repeat(32), source: "build" },
  { revision: 2, status: "live", current: true, image: "example/app:2", container: "sample-r2", createdAt: "2026-11-02T00:00:00.000Z", bundleSha256: "cd".repeat(32), source: "image" },
  { revision: 1, status: "replaced", current: false, image: "example/app:1", container: "sample-r1", createdAt: "2026-11-01T00:00:00.000Z", bundleSha256: "ef".repeat(32), source: "build" }
];
// The last line under the rows: the revisions a rollback can serve, as a refused rollback lists them (round 11, group E).
const TARGETS = "Rollback targets: r1 (r2 is live)";
const IMAGE_FROM = "\"(image from rN)\": the image deploy rN built, re-tagged by env set, env unset, scale or rollback.";
const directories: string[] = [];
let fetchSpy: { readonly mock: { readonly calls: readonly unknown[] } }; // only the call count is read
beforeEach(() => {
  local.logs.mockReset(); local.revisions.mockReset();
  stream([{ kind: "end", reason: "complete" }]);
  local.revisions.mockReturnValue(HISTORY);
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
});
afterEach(async () => {
  const networkCalls = fetchSpy.mock.calls.length;
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  expect(networkCalls).toBe(0);
});
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
/** A revisions text row's cells (the `*` marker dropped): REV, STATUS, DEPLOYED, IMAGE, BUNDLE. */
const cells = (line: string) => line.trim().replace(/^\* /u, "").split(/ {2,}/u);
function stream(events: readonly Event[]) {
  local.logs.mockImplementation(() => (async function* () { yield* events; })());
}
// The tests-only commit loads on the base: an absent module/export fails an assertion, never collection.
async function command(name: "localLogsCommand" | "localRevisionsCommand") {
  const modulePath = "./deploy-local-management.js";
  const module = existsSync(new URL("./deploy-local-management.ts", import.meta.url))
    ? await import(modulePath) as Record<string, unknown> : {};
  const fn = Object.hasOwn(module, name) ? module[name] : undefined;
  expect(fn, `${name} export`).toBeTypeOf("function");
  return fn as (parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor) => Promise<number>;
}

describe("local Docker deployment management CLI", () => {
  it("LMC-01 accepts both local verbs without credentials and keeps remote target checks", () => {
    for (const action of ["logs", "revisions"]) {
      expect(parseDeployArgs([action, ...FLAGS], "/", {})).toMatchObject({ action, target: "local-docker", name: "sample" });
      expect(() => parseDeployArgs([action, "--local-docker"], "/", {})).not.toThrow();
      expect(() => parseDeployArgs([action], "/", {})).toThrow("--local-docker");
      expect(() => parseDeployArgs([action, ...FLAGS, "--control-plane", "https://cp.example"], "/", {})).toThrow("Choose one target");
      expect(() => parseDeployArgs([action, "--control-plane", "https://cp.example"], "/", {})).toThrow("needs --token-file");
    }
    expect(parseDeployArgs(["list", "--local-docker"], "/", {})).toMatchObject({ action: "list", target: "local-docker" });
  });

  it("LMC-02 accepts local revision tail follow runtime and JSON in either flag order", () => {
    for (const tail of [0, 100000]) {
      for (const extra of [["--revision", "2", "--tail", String(tail), "--follow", "--runtime", "--json"], [`--tail=${tail}`, "--json", "--revision=2", "--runtime", "--follow"]]) {
        expect(parseDeployArgs(["logs", ...extra, ...FLAGS], "/", {})).toMatchObject({ revision: 2, tail, follow: true, json: true, logSource: "runtime" });
      }
    }
  });

  it("LMC-03 takes --build locally (the kept build log), and --after only with --build (replaces the old control-plane-only refusal)", () => {
    for (const extra of [["--build"], ["--build", "--after=4"]]) {
      for (const args of [["logs", ...FLAGS, ...extra], ["logs", ...extra, ...FLAGS]]) {
        expect(parseDeployArgs(args, "/", {})).toMatchObject({ logSource: "build" });
      }
    }
    for (const args of [["logs", ...FLAGS, "--after", "0"], ["logs", "--after", "0", ...FLAGS]]) expect(() => parseDeployArgs(args, "/", {})).toThrow("--after needs --build");
  });

  it("LMC-03b accepts the log filters --since and --grep locally, as the control plane does", () => {
    for (const extra of [["--since", "5m"], ["--grep", "needle"], ["--since=2026-11-01T00:00:00Z", "--grep=x"]]) {
      for (const args of [["logs", ...FLAGS, ...extra], ["logs", ...extra, ...FLAGS]]) {
        expect(parseDeployArgs(args, "/", {})).toMatchObject({ action: "logs", target: "local-docker" });
      }
    }
    expect(() => parseDeployArgs(["logs", ...FLAGS, "--since", "5w"], "/", {})).toThrow("--since requires");
    const remote = ["logs", "--control-plane", "https://cp.example", "--token-file", "/synthetic/unused", "--name", "sample"];
    expect(() => parseDeployArgs([...remote, "--since", "5m", "--grep", "needle"], "/", {})).not.toThrow();
  });

  it("LMC-04 validates local numeric bounds and deployment names without changing remote bounds", () => {
    expect(() => parseDeployArgs(["logs", ...FLAGS, "--tail=100001"], "/", {})).toThrow("--tail with --local-docker must be an integer from 0 to 100000");
    for (const value of ["-1", "1.5", "1e2", "9007199254740992"]) {
      expect(() => parseDeployArgs(["logs", ...FLAGS, `--tail=${value}`], "/", {})).toThrow("--tail");
    }
    expect(() => parseDeployArgs(["logs", ...FLAGS, "--revision=0"], "/", {})).toThrow("--revision");
    expect(() => parseDeployArgs(["revisions", ...FLAGS, "--name", "../other"], "/", {})).toThrow("--name");
    const remote = ["logs", "--control-plane", "https://cp.example", "--token-file", "/synthetic/unused", "--name", "sample"];
    expect(parseDeployArgs([...remote, "--tail=9007199254740991"], "/", {}).tail).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => parseDeployArgs([...remote, "--revision=1"], "/", {})).toThrow("--revision requires --build");
  });

  it("LMC-05 documents both targets and the local-only log selection limits", () => {
    for (const action of ["logs", "revisions"] as const) {
      expect(managementUsage(action)).toContain("--local-docker");
      expect(managementUsage(action)).toContain("--control-plane");
      expect(deployHelp()).toContain(`omega deploy ${action} --local-docker`);
      expect(deployHelp()).toContain(`omega deploy ${action} --control-plane`);
    }
    expect(deployHelp()).toContain("--build prints a revision's kept build output");
    expect(deployHelp()).toContain("100000");
  });

  it("LMC-06 dispatches local logs and emits each stdout or stderr line before requesting the next", async () => {
    const run = capture();
    local.logs.mockImplementation(() => (async function* (): AsyncGenerator<Event> {
      yield { kind: "line", stream: "stdout", line: "first" };
      expect(run.out).toEqual(["first"]);
      yield { kind: "line", stream: "stderr", line: "second" };
      expect(run.out).toEqual(["first", "second"]);
      yield { kind: "end", reason: "complete" };
    })());
    expect(await deployCommand(["logs", ...FLAGS, "--revision=2", "--tail=0", "--follow"], run.io)).toBe(0);
    expect(local.logs).toHaveBeenCalledWith({ projectRoot: "/synthetic/local-management", name: "sample", revision: 2, tail: 0, follow: true });
    expect(run.out).toEqual(["first", "second"]);
    expect(run.err).toEqual([]);
    expect(local.revisions).not.toHaveBeenCalled();
  });

  it("LMC-07 leaves revision and tail absent by default and follow disabled", async () => {
    expect(await deployCommand(["logs", ...FLAGS], capture().io)).toBe(0);
    expect(local.logs).toHaveBeenCalledWith({ projectRoot: "/synthetic/local-management", name: "sample", follow: false });
  });

  it("LMC-08 resolves manifest paths and project-name defaults without checking project entries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-local-management-")); directories.push(dir);
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ name: "sample", entries: [] }));
    for (const action of ["logs", "revisions"]) {
      expect(await deployCommand([action, "--local-docker", "--project", path.join(dir, "omega.studio.json")], capture().io)).toBe(0);
    }
    expect(local.logs).toHaveBeenCalledWith({ projectRoot: dir, name: "sample", follow: false });
    expect(local.revisions).toHaveBeenCalledWith({ projectRoot: dir, name: "sample" });
  });

  it("LMC-09 emits one JSON object per log event including the end and stream", async () => {
    const events: Event[] = [
      { kind: "line", stream: "stdout", line: "first\n\tline\u007f\u009b" },
      { kind: "line", stream: "stderr", line: "second" }, { kind: "end", reason: "complete" }
    ];
    stream(events);
    const run = capture();
    expect(await deployCommand(["logs", ...FLAGS, "--json"], run.io)).toBe(0);
    expect(run.out.map((line) => JSON.parse(line) as unknown)).toEqual(events);
    expect(run.out.every((line) => !/[\n\t\u007f\u009b]/u.test(line))).toBe(true);
    expect(run.err).toEqual([]);
  });

  it("LMC-10 uses the supplied output redactor for local log text and JSON", async () => {
    const logs = await command("localLogsCommand");
    for (const extra of [[], ["--json"]]) {
      const output = createDeployOutputRedactor(); output.remember("synthetic-private-span");
      stream([{ kind: "line", stream: "stderr", line: "before synthetic-private-span after" }, { kind: "end", reason: "complete" }]);
      const run = capture();
      expect(await logs(parseDeployArgs(["logs", ...FLAGS, ...extra], "/", {}), run.io, output)).toBe(0);
      expect(run.out.join("\n")).not.toContain("synthetic-private-span");
      expect(run.out.join("\n")).toContain("before [redacted] after");
    }
  });

  it("LMC-11 maps all end reasons to exit codes and hints in text and JSON", async () => {
    for (const [reason, code] of [["complete", 0], ["container stopped", 0], ["no such revision", 1], ["no container", 1]] as const) {
      for (const extra of [[], ["--json"]]) {
        stream([{ kind: "end", reason }]);
        const run = capture();
        expect(await deployCommand(["logs", ...FLAGS, ...extra], run.io), reason).toBe(code);
        if (code === 1) {
          expect(run.err).toHaveLength(1);
          expect(run.err[0]).toContain(reason);
          expect(run.err[0]).toContain("omega deploy --local-docker");
        }
        if (extra.length) expect(run.out.map((line) => JSON.parse(line) as unknown)).toEqual([{ kind: "end", reason }]);
      }
    }
  });

  it("LMC-12 reports absent revision records with exit one and a local deployment hint", async () => {
    local.revisions.mockReturnValue(undefined);
    for (const extra of [[], ["--json"]]) {
      const run = capture();
      expect(await deployCommand(["revisions", ...FLAGS, ...extra], run.io)).toBe(1);
      expect(run.out).toEqual([]);
      expect(run.err).toHaveLength(1);
      expect(run.err[0]).toContain("No local Docker deployment");
      expect(run.err[0]).toContain("omega deploy --local-docker");
    }
    expect(local.revisions).toHaveBeenCalledWith({ projectRoot: "/synthetic/local-management", name: "sample" });
  });

  it("LMC-13 prints one revision row with status date image and short digest marking only current", async () => {
    const run = capture();
    expect(await deployCommand(["revisions", ...FLAGS], run.io)).toBe(0);
    expect(run.out).toHaveLength(5);
    // A header row first (one IMAGE column carries the rollback answer, so no ROLLBACK column); then one line names the rollback targets.
    expect(run.out[0]).toBe("    REV  STATUS    DEPLOYED                  IMAGE          BUNDLE        CHANGE");
    expect(run.out[4]).toBe(TARGETS);
    for (const [index, revision] of HISTORY.entries()) {
      const row = run.out[index + 1]!;
      expect(row).toContain(`r${revision.revision}`);
      expect(row).toContain(revision.status);
      expect(row).toContain(revision.createdAt);
      expect(row).toContain(revision.image);
      expect(row).toContain(revision.bundleSha256.slice(0, 12));
      expect(row).not.toContain(revision.bundleSha256);
      expect(row.includes("*")).toBe(revision.current);
    }
    expect(run.err).toEqual([]);
    expect(local.logs).not.toHaveBeenCalled();
  });

  it("LMC-14 emits one JSON object per revision retaining all local view fields", async () => {
    const run = capture();
    expect(await deployCommand(["revisions", ...FLAGS, "--json"], run.io)).toBe(0);
    // JSON is one object per revision only: no footer.
    expect(run.out.map((line) => JSON.parse(line) as unknown)).toEqual(HISTORY);
    expect(run.err).toEqual([]);
  });

  it("prints a draining revision's status column with its window and keeps its JSON fields", async () => {
    const today = capture();
    expect(await deployCommand(["revisions", ...FLAGS], today.io)).toBe(0);
    const drained = { ...HISTORY[2], draining: true, drainSeconds: 30 };
    const stuck = { ...HISTORY[2], draining: false, retiredRunning: true };
    for (const [view, word] of [[drained, "draining (stop window 30 s)"], [{ ...HISTORY[2], draining: true }, "draining"],
      [stuck, "retired, still running (the next deploy stops it)"],
      [{ ...HISTORY[1], draining: false, retiredRunning: true }, null],
      [Object.assign(Object.create({ draining: true, drainSeconds: 30 }), HISTORY[2]), "replaced"],
      [Object.assign(Object.create({ retiredRunning: true }), HISTORY[2]), "replaced"]] as const) {
      // A row that is not replaced keeps its own status whatever it carries.
      if (word === null) { local.revisions.mockReturnValue([HISTORY[0], view, HISTORY[2]]); }
      else local.revisions.mockReturnValue([HISTORY[0], HISTORY[1], view]);
      const run = capture();
      expect(await deployCommand(["revisions", ...FLAGS], run.io)).toBe(0);
      if (word === null) expect(run.out).toEqual(today.out);
      else {
        expect(run.out.map(cells)).toEqual(today.out.map(cells).map((row, index) => index === 3 ? [row[0], word, ...row.slice(2)] : row));
        // A draining or still-running revision can still be rolled back to: its image is shown.
        expect(cells(run.out[3]!)[3]).toBe("example/app:1");
      }
    }
    for (const view of [drained, stuck]) {
      local.revisions.mockResolvedValue([HISTORY[0], HISTORY[1], view]);
      const json = capture();
      expect(await deployCommand(["revisions", ...FLAGS, "--json"], json.io)).toBe(0);
      expect(json.out.map((line) => JSON.parse(line) as unknown)).toEqual([HISTORY[0], HISTORY[1], view]);
    }
  });

  it("says \"image removed\" once, in the IMAGE column, for a revision whose image was removed, and keeps the JSON field", async () => {
    const today = capture();
    expect(await deployCommand(["revisions", ...FLAGS], today.io)).toBe(0);
    const removed = { ...HISTORY[2], imageRemoved: true };
    local.revisions.mockReturnValue([HISTORY[0], HISTORY[1], removed]);
    const run = capture();
    expect(await deployCommand(["revisions", ...FLAGS], run.io)).toBe(0);
    // The IMAGE column says "image removed" where the tag no longer names an image; no other column repeats it.
    // The last line (the rollback targets) loses r1, checked below.
    expect(run.out.slice(0, -1).map(cells)).toEqual(today.out.slice(0, -1).map(cells).map((row, index) => index === 3 ? [row[0], "replaced", row[2], "image removed", row[4], row[5]] : row));
    expect(run.out.slice(1, -1).join("\n").match(/image removed|\(removed\)/g)).toEqual(["image removed"]);
    expect(run.out.at(-1)).toBe("Rollback targets: none (r2 is live)");
    expect(run.out.join("\n")).not.toContain("redeploy");
    // Only an own true field marks the row.
    for (const view of [{ ...HISTORY[2], imageRemoved: false }, Object.assign(Object.create({ imageRemoved: true }), HISTORY[2])]) {
      local.revisions.mockReturnValue([HISTORY[0], HISTORY[1], view]);
      const plain = capture();
      expect(await deployCommand(["revisions", ...FLAGS], plain.io)).toBe(0);
      expect(plain.out).toEqual(today.out);
    }
    local.revisions.mockReturnValue([HISTORY[0], HISTORY[1], removed]);
    const json = capture();
    expect(await deployCommand(["revisions", ...FLAGS, "--json"], json.io)).toBe(0);
    expect(json.out.map((line) => JSON.parse(line) as unknown)).toEqual([HISTORY[0], HISTORY[1], removed]);
  });

  it("REVISIONS-TABLE aligns every column under its header, and IMAGE reads the tag served or \"image removed\" (a failed revision's removed image too)", async () => {
    local.revisions.mockReturnValue([{ ...HISTORY[0], imageRemoved: true }, HISTORY[1], { ...HISTORY[2], imageRemoved: true },
      { ...HISTORY[2], revision: 0, image: "example/app:a-much-longer-tag", bundleSha256: "01".repeat(32) }]);
    const run = capture();
    expect(await deployCommand(["revisions", ...FLAGS], run.io)).toBe(0);
    expect(run.out).toEqual([
      "    REV  STATUS    DEPLOYED                  IMAGE                          BUNDLE        CHANGE",
      "    r3   failed    2026-11-03T00:00:00.000Z  image removed                  abababababab  deploy (built)",
      "  * r2   live      2026-11-02T00:00:00.000Z  example/app:2                  cdcdcdcdcdcd  deploy (image given)",
      "    r1   replaced  2026-11-01T00:00:00.000Z  image removed                  efefefefefef  deploy (built)",
      "    r0   replaced  2026-11-01T00:00:00.000Z  example/app:a-much-longer-tag  010101010101  deploy (built)",
      "Rollback targets: r0 (r2 is live)"]);
  });

  it("REVISIONS-PROVENANCE: IMAGE shows the tag served and \"(image from rN)\" for an env set or scale revision; CHANGE says the change and STATUS which revision a rollback replaced", async () => {
    const at = "2026-11-04T00:00:00.000Z";
    const tagged = (revision: number) => ({ ...HISTORY[1], revision, image: `example/app:r${revision}` });
    local.revisions.mockReturnValue([
      { ...tagged(7), current: false, status: "replaced", imageOf: 3, change: "scale" },
      { ...tagged(6), current: false, status: "failed", failure: "release command exit 3", imageOf: 3, change: "env" },
      { ...tagged(5), current: false, status: "replaced", rolledBackAt: at },
      { ...tagged(4), current: true, status: "live", imageOf: 3, change: "env", rolledBackAt: at, rolledBackFrom: 7 },
      { ...tagged(3), current: false, status: "replaced" }]);
    const run = capture();
    expect(await deployCommand(["revisions", ...FLAGS], run.io)).toBe(0);
    // The tag of an env set or scale revision differs from the revision it serves (env set re-tags): IMAGE shows the tag actually served and
    // says whose image it is; CHANGE names the change (here no record is readable, so without the names), so it is said once.
    expect(run.out.slice(1, -2).map((line) => { const row = cells(line); return [row[0], row[1], row[3], row[5]]; })).toEqual([
      ["r7", "replaced", "example/app:r7 (image from r3)", "scale"],
      ["r6", "failed (release command exit 3)", "example/app:r6 (image from r3)", "env set or unset"],
      // Round 11: an older record's in-place rollback marks are not shown; STATUS stays neutral.
      ["r5", "replaced", "example/app:r5", "deploy (image given)"],
      ["r4", "live", "example/app:r4 (image from r3)", "env set or unset"],
      ["r3", "replaced", "example/app:r3", "deploy (image given)"]]);
    expect(run.out.slice(-2)).toEqual(["Rollback targets: r3, r5, r7 (r4 is live)", IMAGE_FROM]);
    // A revision whose tag is the one it serves already agrees with itself: no "(image from r3)" after it.
    local.revisions.mockReturnValue([{ ...tagged(4), current: true, status: "live", imageOf: 3, change: "env" }, { ...tagged(3), image: tagged(4).image, status: "replaced", current: false }]);
    const same = capture();
    expect(await deployCommand(["revisions", ...FLAGS], same.io)).toBe(0);
    expect(cells(same.out[1]!).filter((_, index) => index === 1 || index === 3)).toEqual(["live", "example/app:r4"]);
    // Only own fields of the right type say anything.
    local.revisions.mockReturnValue([Object.assign(Object.create({ imageOf: 3, change: "env", rolledBackAt: at }), { ...HISTORY[1], imageOf: 3 }),
      { ...HISTORY[2], imageOf: 3, change: "rename", rolledBackFrom: 2 }]);
    const plain = capture();
    expect(await deployCommand(["revisions", ...FLAGS], plain.io)).toBe(0);
    expect(plain.out.slice(1, -1).map((line) => cells(line)[1])).toEqual(["live", "replaced"]);
    // JSON prints the view as it is: the provenance fields are additive.
    const json = capture();
    local.revisions.mockReturnValue([{ ...HISTORY[1], imageOf: 3, change: "env", rolledBackAt: at, rolledBackFrom: 7 }]);
    expect(await deployCommand(["revisions", ...FLAGS, "--json"], json.io)).toBe(0);
    expect(json.out.map((line) => JSON.parse(line) as unknown)).toEqual([{ ...HISTORY[1], imageOf: 3, change: "env", rolledBackAt: at, rolledBackFrom: 7 }]);
  });

  it("LMC-15 distinguishes an empty revision record from a missing record", async () => {
    local.revisions.mockReturnValue([]);
    const run = capture();
    expect(await deployCommand(["revisions", ...FLAGS], run.io)).toBe(0);
    expect(run.out).toEqual([]);
    expect(run.err).toEqual([]);
  });

  it("LMC-16 ignores inherited log options rather than forwarding them to Docker", async () => {
    const logs = await command("localLogsCommand");
    const parsed = Object.assign(Object.create({ revision: 99, tail: 42, follow: true }) as DeployArgs, parseDeployArgs(["logs", ...FLAGS], "/", {}));
    expect(await logs(parsed, capture().io, createDeployOutputRedactor())).toBe(0);
    expect(local.logs).toHaveBeenCalledWith({ projectRoot: "/synthetic/local-management", name: "sample", follow: false });
  });

  it("LMC-17 applies the supplied redactor to revision text and JSON", async () => {
    const revisions = await command("localRevisionsCommand");
    local.revisions.mockReturnValue([{ ...HISTORY[0], image: "example/synthetic-private-span:3" }]);
    for (const extra of [[], ["--json"]]) {
      const output = createDeployOutputRedactor(); output.remember("synthetic-private-span");
      const run = capture();
      expect(await revisions(parseDeployArgs(["revisions", ...FLAGS, ...extra], "/", {}), run.io, output)).toBe(0);
      expect(run.out.join("\n")).not.toContain("synthetic-private-span");
      expect(run.out.join("\n")).toContain("example/[redacted]:3");
    }
  });

  it("LMC-18 reports streaming errors after preserving already printed lines", async () => {
    local.logs.mockImplementation(() => (async function* (): AsyncGenerator<Event> {
      yield { kind: "line", stream: "stdout", line: "already printed" };
      throw new Error("Docker log stream failed");
    })());
    const run = capture();
    expect(await deployCommand(["logs", ...FLAGS], run.io)).toBe(1);
    expect(run.out).toEqual(["already printed"]);
    expect(run.err).toEqual(["Docker log stream failed"]);
  });
});
