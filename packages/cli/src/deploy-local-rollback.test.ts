// `omega deploy rollback <n> --local-docker`: the CLI form. The deployer is replaced by a synthetic seam; its own
// behaviour (record, image checks, cutover) is covered in agent-server's local-docker-rollback.test.ts.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ rollback: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, rollbackLocalDocker: local.rollback };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-rollback-cli-"));
  local.rollback.mockReset();
  local.rollback.mockResolvedValue({
    name: "sample", revision: 3, previousRevision: 2, url: "http://127.0.0.1:18100", port: 18100, container: "omega-deploy-sample-r3",
    image: "omega-deploy-sample:r3", volume: "omega-deploy-sample-data", tokenFile: path.join(dir, "token"), studioUrl: null,
    entries: [{ id: "greet", status: "ready", error: null }], rollbackTarget: { revision: 1, image: "omega-deploy-sample:r1", forward: false }
  });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];

describe("omega deploy rollback <n> --local-docker (CLI)", () => {
  it("local rollback serves revision n's recorded image again without a build", async () => {
    const run = capture({ ROLLBACK_SECRET: "rollback-secret-value" });
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes", "--secret", "ROLLBACK_SECRET", "--env", "GREETING=again"], run.io)).toBe(0);
    expect(run.out).toContain("Rolled back sample to revision 1: revision 3 is live (it serves revision 1's image omega-deploy-sample:r1; revision 2 was live).");
    // The URL it serves at, then the undo command, without --prefix for the default prefix.
    expect(run.out.slice(-3)).toEqual(["Rolled back sample to revision 1: revision 3 is live (it serves revision 1's image omega-deploy-sample:r1; revision 2 was live).", "Serving at http://127.0.0.1:18100",
      `To undo: omega deploy rollback 2 --local-docker --project ${dir} --name sample --yes`]);
    expect(local.rollback).toHaveBeenCalledTimes(1);
    const options = local.rollback.mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({ projectPath: dir, name: "sample", revision: 1, prefix: "omega-deploy",
      env: { GREETING: "again" }, secrets: { ROLLBACK_SECRET: "rollback-secret-value" } });
    for (const key of ["runtimeImage", "rebuildRuntime", "baseImage", "drainTimeoutS"]) expect(Object.hasOwn(options, key), key).toBe(false);
    expect(run.out.join("\n")).not.toContain("rollback-secret-value");

    const json = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ deployment: { name: "sample", revision: 3 }, rollback: { from: 2, to: 1, revision: 3, completed: true } });
    expect(json.out.join("\n")).not.toContain("To undo");

    // A deployment on another prefix gets --prefix in its undo command; the default prefix spelled out does not.
    const prefixed = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--prefix", "team-a", "--yes"], prefixed.io)).toBe(0);
    expect(prefixed.out.at(-1)).toBe(`To undo: omega deploy rollback 2 --local-docker --project ${dir} --name sample --prefix team-a --yes`);
    const spelled = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--prefix", "omega-deploy", "--yes"], spelled.io)).toBe(0);
    expect(spelled.out.at(-1)).toBe(`To undo: omega deploy rollback 2 --local-docker --project ${dir} --name sample --yes`);
    expect(deployHelp()).toContain("omega deploy rollback <revision> --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] --yes [--json]");
  });

  it("local rollback refuses without --yes, for the current revision, a failed revision or an unknown revision, before docker runs", async () => {
    expect(parseDeployArgs(["rollback", "3", ...FLAGS()], "/", {})).toMatchObject({ action: "rollback", revision: 3, target: "local-docker" });
    expect(() => parseDeployArgs(["rollback", ...FLAGS()], "/", {})).toThrow("needs the revision to serve again");
    expect(() => parseDeployArgs(["rollback", "2", "--local-docker", "--name", "Bad_Name"], "/", {})).toThrow("valid --name");
    expect(() => parseDeployArgs(["rollback", "2", ...FLAGS(), "--drain-timeout", "5"], "/", {})).toThrow("--drain-timeout is for omega deploy --local-docker");
    expect(parseDeployArgs(["rotate-token", "--local-docker"], "/", {})).toMatchObject({ action: "rotate-token", target: "local-docker" });
    const refused = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS()], refused.io)).toBe(2);
    // Round 11 (S6): the refusal ends with the command to confirm, this one with --yes.
    expect(refused.err).toEqual([`Rollback serves an earlier revision in place of the live one.\nTo confirm: omega deploy rollback 1 ${FLAGS().join(" ")} --yes`]);
    expect(local.rollback).not.toHaveBeenCalled();
    // The deployer's refusals print as they are, exit 2: nothing changed.
    const { LocalDeployError } = await import("@omega/agent-server");
    local.rollback.mockRejectedValueOnce(new LocalDeployError("Revision 2 of sample is already live; there is nothing to roll back."));
    const current = capture();
    expect(await deployCommand(["rollback", "2", ...FLAGS(), "--yes"], current.io)).toBe(2);
    expect(current.err).toEqual(["Revision 2 of sample is already live; there is nothing to roll back."]);
  });
});
describe("omega deploy rollback <n> --local-docker names the limits it no longer serves", () => {
  const rolled = (limitChanges: readonly Record<string, unknown>[] | undefined) => local.rollback.mockResolvedValueOnce({
    name: "sample", revision: 3, previousRevision: 2, url: "http://127.0.0.1:18100", port: 18100, container: "omega-deploy-sample-r3",
    image: "omega-deploy-sample:r3", volume: "omega-deploy-sample-data", tokenFile: path.join(dir, "token"), studioUrl: null,
    entries: [{ id: "greet", status: "ready", error: null }], rollbackTarget: { revision: 1, image: "omega-deploy-sample:r1", forward: false },
    ...(limitChanges === undefined ? {} : { limitChanges })
  });
  it("ROLLBACK-KEEP-HINT prints the scale command that keeps a limit the live revision had, after Serving at and before the undo", async () => {
    rolled([{ limit: "memory", serves: null, was: "768m", wasRevision: 2 }]);
    const run = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(run.out.slice(-4)).toEqual(["Rolled back sample to revision 1: revision 3 is live (it serves revision 1's image omega-deploy-sample:r1; revision 2 was live).", "Serving at http://127.0.0.1:18100",
      `To keep 768m: omega deploy scale --local-docker --project ${dir} --name sample --memory 768m --yes`, `To undo: omega deploy rollback 2 --local-docker --project ${dir} --name sample --yes`]);
  });
  it("ROLLBACK-KEEP-HINT-BOTH names both limits in one command, and a changed (not only dropped) limit too", async () => {
    rolled([{ limit: "memory", serves: "512m", was: "768m", wasRevision: 2 }, { limit: "cpus", serves: null, was: 1.5, wasRevision: 2 }]);
    const run = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(run.out.at(-2)).toBe(`To keep 768m and 1.5 CPUs: omega deploy scale --local-docker --project ${dir} --name sample --memory 768m --cpus 1.5 --yes`);
    rolled([{ limit: "cpus", serves: 1, was: 2, wasRevision: 2 }]);
    const cpus = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], cpus.io)).toBe(0);
    expect(cpus.out.at(-2)).toBe(`To keep 2 CPUs: omega deploy scale --local-docker --project ${dir} --name sample --cpus 2 --yes`);
  });
  it("ROLLBACK-KEEP-HINT-NONE prints no hint when the live revision had no limit to keep, or nothing changed", async () => {
    rolled([{ limit: "memory", serves: "512m", was: null, wasRevision: 2 }]);
    const added = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], added.io)).toBe(0);
    const plain = ["Rolled back sample to revision 1: revision 3 is live (it serves revision 1's image omega-deploy-sample:r1; revision 2 was live).", "Serving at http://127.0.0.1:18100", `To undo: omega deploy rollback 2 --local-docker --project ${dir} --name sample --yes`];
    expect(added.out.slice(-3)).toEqual(plain);
    rolled(undefined);
    const same = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], same.io)).toBe(0);
    expect(same.out.slice(-3)).toEqual(plain);
    expect([...added.out, ...same.out].some((line) => line.startsWith("To keep"))).toBe(false);
  });
  it("ROLLBACK-KEEP-HINT-JSON keeps --json stdout one JSON document that carries the limit changes", async () => {
    rolled([{ limit: "memory", serves: null, was: "768m", wasRevision: 2 }]);
    const json = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ deployment: { limitChanges: [{ limit: "memory", serves: null, was: "768m", wasRevision: 2 }] } });
  });
  it("ROLLBACK-KEEP-HINT-PREFIX names a non-default --prefix in the command", async () => {
    rolled([{ limit: "memory", serves: null, was: "768m", wasRevision: 2 }]);
    const run = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--prefix", "team", "--yes"], run.io)).toBe(0);
    expect(run.out.at(-2)).toBe(`To keep 768m: omega deploy scale --local-docker --project ${dir} --name sample --prefix team --memory 768m --yes`);
  });
});
describe("omega deploy rollback <n> --local-docker behind a front", () => {
  it("a rollback of a deployment behind a front is a managed front cutover at the committed generation; without a front it is not", async () => {
    const run = capture();
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(Object.hasOwn(local.rollback.mock.calls[0]![0] as object, "managedRevision")).toBe(false);
    const { localNames, recordDirectory } = await import("@omega/agent-server");
    const runtime = { deploymentId: "sample", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
    await mkdir(recordDirectory(dir, "sample"), { recursive: true });
    await writeFile(path.join(recordDirectory(dir, "sample"), "deployment.json"), JSON.stringify({ generation: 1,
      schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 18100, volume: "omega-deploy-sample-data", studio: true, current: 2,
      revisions: [
        { revision: 1, image: "omega-deploy-sample:r1", container: "omega-deploy-sample-r1", createdAt: "2026-01-01T00:00:00Z", status: "replaced", bundleSha256: "a", contentSha256: "b" },
        { revision: 2, image: "omega-deploy-sample:r2", container: "omega-deploy-sample-r2", createdAt: "2026-01-02T00:00:00Z", status: "live", bundleSha256: "c", contentSha256: "d" }],
      managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "bootstrap-boot-two", runtime, committedAdmissionGeneration: 5 } },
      front: { containerId: "c".repeat(64), network: localNames("omega-deploy", "sample").network, generation: 3, targetRevision: 2 }
    }));
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], capture().io)).toBe(0);
    expect((local.rollback.mock.calls[1]![0] as Record<string, unknown>).managedRevision).toEqual({ expectedAdmissionGeneration: 5, frontCutover: true });
    // Emergency-stopped behind a front: no managed opt-in is passed, so the deployer refuses it as it does without a front.
    const file = path.join(recordDirectory(dir, "sample"), "deployment.json");
    const stopped = { ...JSON.parse(await readFile(file, "utf8")), stopped: { at: "2026-11-20T00:00:00.000Z", by: "operator", cancelInFlight: false } };
    await writeFile(file, JSON.stringify(stopped));
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], capture().io)).toBe(0);
    expect(Object.hasOwn(local.rollback.mock.calls[2]![0] as object, "managedRevision")).toBe(false);
  });
});
describe("omega deploy rollback <n> --local-docker before the first front", () => {
  it("a rollback of a managed deployment with no front is a managed front cutover at the committed generation", async () => {
    const { recordDirectory } = await import("@omega/agent-server");
    const runtime = { deploymentId: "sample", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
    await mkdir(recordDirectory(dir, "sample"), { recursive: true });
    await writeFile(path.join(recordDirectory(dir, "sample"), "deployment.json"), JSON.stringify({ generation: 1,
      schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 18100, volume: "omega-deploy-sample-data", studio: true, current: 2,
      revisions: [
        { revision: 1, image: "omega-deploy-sample:r1", container: "omega-deploy-sample-r1", createdAt: "2026-01-01T00:00:00Z", status: "replaced", bundleSha256: "a", contentSha256: "b" },
        { revision: 2, image: "omega-deploy-sample:r2", container: "omega-deploy-sample-r2", createdAt: "2026-01-02T00:00:00Z", status: "live", bundleSha256: "c", contentSha256: "d" }],
      managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "bootstrap-boot-two", runtime, committedAdmissionGeneration: 2 } }
    }));
    expect(await deployCommand(["rollback", "1", ...FLAGS(), "--yes"], capture().io)).toBe(0);
    expect((local.rollback.mock.calls[0]![0] as Record<string, unknown>).managedRevision).toEqual({ expectedAdmissionGeneration: 2, frontCutover: true });
  });
});
describe("omega deploy rollback <n> --local-docker: options it would ignore", () => {
  it("local rollback refuses build, runtime and port options it would otherwise ignore, before docker runs", () => {
    for (const flag of [["--base-image", "node:22"], ["--rebuild-runtime"], ["--runtime-image", "r:1"], ["--no-studio"], ["--port", "8123"], ["--keep-data"]]) {
      const reason = flag[0] === "--port" ? "rollback keeps the deployment's port; --port applies to omega deploy --local-docker."
        : "serves revision n's recorded image as it was deployed";
      expect(() => parseDeployArgs(["rollback", "1", "--local-docker", "--yes", ...flag]), flag[0]).toThrow(reason);
    }
  });
});

