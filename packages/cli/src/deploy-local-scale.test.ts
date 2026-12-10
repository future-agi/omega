import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";

// omega deploy scale and sizes --local-docker. The deployer is replaced by a recorder: flags, the confirmation and the
// output are checked here, with no Docker; the deploy path itself is agent-server's local-docker-resources.test.ts.
const fake = vi.hoisted(() => ({ calls: [] as Array<[string, unknown]>, scaled: undefined as unknown, sizes: undefined as unknown, error: undefined as unknown }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual,
    scaleLocalDocker: async (options: unknown) => { fake.calls.push(["scale", options]); if (fake.error !== undefined) throw fake.error; return fake.scaled; },
    localDockerSizes: async (options: unknown) => { fake.calls.push(["sizes", options]); if (fake.error !== undefined) throw fake.error; return fake.sizes; } };
});

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-scale-cli-")));
  fake.calls = []; fake.error = undefined;
  fake.scaled = { name: "sample", revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-sample-r3", image: "omega-sample:r3",
    limits: { memory: "1g", cpus: 2 }, limitChanges: [{ limit: "memory", serves: "1g", was: null, wasRevision: 2 }, { limit: "cpus", serves: 2, was: 0.5, wasRevision: 2 }] };
  fake.sizes = { host: { cpus: 8, memoryBytes: 17179869184 }, deployment: { name: "sample", revision: 2, memory: "512m", cpus: 0.5 } };
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} as NodeJS.ProcessEnv } };
}
const flags = () => ["--local-docker", "--project", root, "--name", "sample"];

describe("omega deploy scale and sizes --local-docker", () => {
  it("SIZES-LOCAL: prints the Docker host's CPUs and memory and the live revision's limits", async () => {
    const run = capture();
    expect(await deployCommand(["sizes", ...flags()], run.io)).toBe(0);
    expect(fake.calls).toEqual([["sizes", { projectRoot: root, name: "sample" }]]);
    const text = run.out.join("\n");
    expect(text).toMatch(/Docker host: 8 CPUs, 16 GiB memory/);
    expect(text).toMatch(/sample revision 2: --memory 512m --cpus 0\.5/);
    const json = capture();
    expect(await deployCommand(["sizes", ...flags(), "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toEqual(fake.sizes);
    fake.sizes = { host: { cpus: 2, memoryBytes: 1073741824 }, deployment: null };
    const none = capture();
    expect(await deployCommand(["sizes", ...flags()], none.io)).toBe(0);
    expect(none.out.join("\n")).toMatch(/Docker host: 2 CPUs, 1 GiB memory/);
    expect(none.out.join("\n")).toMatch(/No live local deployment named sample/);
  });

  it("SCALE-LOCAL-RESOURCES-NEW-REVISION: --memory and --cpus reach the deployer, which starts a new revision", async () => {
    const run = capture();
    expect(await deployCommand(["scale", ...flags(), "--memory", "1g", "--cpus", "2", "--yes"], run.io)).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]![0]).toBe("scale");
    expect(fake.calls[0]![1]).toMatchObject({ projectPath: root, name: "sample", memory: "1g", cpus: 2, env: {}, secrets: {} });
    expect(run.out.at(-2)).toBe("Scaled sample: revision 3 is live (memory 1g, was no limit; cpus 2, was 0.5).");
    // The direct inverse: a limit that was not set goes back to none.
    expect(run.out.at(-1)).toBe(`To undo: omega deploy scale --local-docker --project ${root} --name sample --memory none --cpus 0.5 --yes`);
    const json = capture();
    expect(await deployCommand(["scale", ...flags(), "--memory", "1g", "--yes", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ deployment: { name: "sample", revision: 3 }, scale: { from: 2, to: 3, memory: "1g" } });
    fake.error = new Error("sample has no live revision to scale; deploy it first.");
    const failed = capture();
    expect(await deployCommand(["scale", ...flags(), "--cpus", "1", "--yes"], failed.io)).toBe(1);
    expect(failed.err.join("\n")).toMatch(/no live revision to scale/);
  });

  it("SCALE-LOCAL-BEFORE-AFTER: the scale line is two short clauses in one parenthesis, each limit before and after, \"no limit\" for one not set, never a stacked parenthesis", async () => {
    const scaled = (limits: unknown, limitChanges?: unknown) => ({ name: "rbt", revision: 2, previousRevision: 1, url: "http://127.0.0.1:18721", port: 18721,
      container: "omega-deploy-rbt-r2", image: "omega-deploy-rbt:r2", limits, ...(limitChanges === undefined ? {} : { limitChanges }) });
    for (const [result, flag, line] of [
      [scaled({ memory: "768m", cpus: null }, [{ limit: "memory", serves: "768m", was: null, wasRevision: 1 }]), ["--memory", "768m"],
        "Scaled rbt: revision 2 is live (memory 768m, was no limit; cpus unchanged)."],
      [scaled({ memory: "768m", cpus: 1.5 }, [{ limit: "cpus", serves: 1.5, was: null, wasRevision: 1 }]), ["--cpus", "1.5"],
        "Scaled rbt: revision 2 is live (memory unchanged at 768m; cpus 1.5, was no limit)."],
      [scaled({ memory: null, cpus: 1 }, [{ limit: "memory", serves: null, was: "512m", wasRevision: 1 }, { limit: "cpus", serves: 1, was: 2, wasRevision: 1 }]), ["--memory", "512m"],
        "Scaled rbt: revision 2 is live (memory no limit, was 512m; cpus 1, was 2)."],
      [scaled({ memory: "768m", cpus: null }), ["--memory", "768m"],
        "Scaled rbt: revision 2 is live (memory unchanged at 768m; cpus unchanged)."]
    ] as const) {
      fake.scaled = result;
      const run = capture();
      expect(await deployCommand(["scale", "--local-docker", "--project", root, "--name", "rbt", ...flag, "--yes"], run.io)).toBe(0);
      expect(run.out.find((item) => item.startsWith("Scaled "))).toBe(line); // round 10: the To undo line follows it
      expect(run.out.join("\n")).not.toMatch(/default|\(revision 1 was\)|revision 1 was live/);
      // One parenthesis, never stacked: after the first "(" no other "(" opens.
      expect(line.split("(").length).toBe(2);
    }
  });

  it("SCALE-LOCAL-BEHIND-FRONT: a scale of a deployment behind a front asks for a managed front cutover at the committed generation, and not when it is stopped", async () => {
    const { localNames, recordDirectory } = await import("@omega/agent-server");
    const file = path.join(recordDirectory(root, "sample"), "deployment.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const runtime = { deploymentId: "sample", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
    const record = { generation: 1, schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123, volume: "omega-deploy-sample-data",
      studio: true, current: 2, revisions: [{ revision: 2, image: "omega-deploy-sample:r2", container: "omega-deploy-sample-r2", createdAt: "2026-01-02T00:00:00Z",
        status: "live", bundleSha256: "c", contentSha256: "d" }],
      managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "bootstrap-boot-two", runtime, committedAdmissionGeneration: 6 } },
      front: { containerId: "c".repeat(64), network: localNames("omega-deploy", "sample").network, generation: 2, targetRevision: 2 } };
    writeFileSync(file, JSON.stringify(record));
    expect(await deployCommand(["scale", ...flags(), "--memory", "1g", "--yes"], capture().io)).toBe(0);
    expect((fake.calls.at(-1)![1] as Record<string, unknown>).managedRevision).toEqual({ expectedAdmissionGeneration: 6, frontCutover: true });
    writeFileSync(file, JSON.stringify({ ...record, stopped: { at: "2026-11-20T00:00:00.000Z", by: "operator", cancelInFlight: false } }));
    expect(await deployCommand(["scale", ...flags(), "--memory", "1g", "--yes"], capture().io)).toBe(0);
    expect(Object.hasOwn(fake.calls.at(-1)![1] as object, "managedRevision")).toBe(false);
  });

  it("SCALE-LOCAL-MANAGED-NO-FRONT: a scale of a managed deployment before its first front asks for a managed front cutover; an unmanaged one does not", async () => {
    const { recordDirectory } = await import("@omega/agent-server");
    const file = path.join(recordDirectory(root, "sample"), "deployment.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const runtime = { deploymentId: "sample", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
    const unmanaged = { generation: 1, schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123, volume: "omega-deploy-sample-data",
      studio: true, current: 2, revisions: [{ revision: 2, image: "omega-deploy-sample:r2", container: "omega-deploy-sample-r2", createdAt: "2026-01-02T00:00:00Z",
        status: "live", bundleSha256: "c", contentSha256: "d" }] };
    writeFileSync(file, JSON.stringify({ ...unmanaged,
      managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "bootstrap-boot-two", runtime, committedAdmissionGeneration: 3 } } }));
    expect(await deployCommand(["scale", ...flags(), "--memory", "768m", "--yes"], capture().io)).toBe(0);
    expect((fake.calls.at(-1)![1] as Record<string, unknown>).managedRevision).toEqual({ expectedAdmissionGeneration: 3, frontCutover: true });
    writeFileSync(file, JSON.stringify(unmanaged));
    expect(await deployCommand(["scale", ...flags(), "--memory", "768m", "--yes"], capture().io)).toBe(0);
    expect(Object.hasOwn(fake.calls.at(-1)![1] as object, "managedRevision")).toBe(false);
  });

  it("SCALE-LOCAL-FAILURE: a failed scale prints the deployer's error alone, without the logs hint about --project, --name and --revision", async () => {
    fake.error = new Error("Revision 3 of sample did not become healthy: timeout Revision 2 is serving again. See omega deploy logs --local-docker --name sample --revision 3.");
    const failed = capture();
    expect(await deployCommand(["scale", ...flags(), "--memory", "1g", "--yes"], failed.io)).toBe(1);
    expect(failed.err).toEqual(["Revision 3 of sample did not become healthy: timeout Revision 2 is serving again. See omega deploy logs --local-docker --name sample --revision 3."]);
  });

  it("SCALE-LOCAL-NEEDS-YES: a scale without --yes refuses (exit 2) before the deployer is called", async () => {
    const run = capture();
    expect(await deployCommand(["scale", ...flags(), "--memory", "1g"], run.io)).toBe(2);
    expect(run.err.join("\n")).toMatch(/--yes/);
    expect(fake.calls).toEqual([]);
  });

  it("SCALE-LOCAL-REPLICAS-REASON: more than one replica is refused with the missing capability named", async () => {
    const run = capture();
    expect(await deployCommand(["scale", ...flags(), "--replicas", "2", "--yes"], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("--replicas 2: a local deployment runs one container; its front serves one revision at a time.");
    expect(run.err.join("\n")).not.toMatch(/until the loopback front lands|row 41/);
    expect(fake.calls).toEqual([]);
    const one = capture();
    expect(await deployCommand(["scale", ...flags(), "--replicas", "1"], one.io)).toBe(0);
    expect(one.out.join("\n")).toMatch(/already runs one container/);
    expect(one.out.join("\n")).not.toMatch(/until the loopback front lands|row 41/);
    expect(fake.calls).toEqual([]);
    for (const bad of ["0", "x", "1.5"]) expect(() => parseDeployArgs(["scale", ...flags(), "--replicas", bad])).toThrow("--replicas must be");
    // The control plane's replica range stays --min/--max; the local limits stay --memory/--cpus.
    const remote = ["--control-plane", "https://cp.example/omega", "--token-file", "/fixed/token", "--name", "sample"];
    expect(() => parseDeployArgs(["scale", ...remote, "--replicas", "2", "--yes"])).toThrow("--replicas is for omega deploy scale --local-docker");
    expect(() => parseDeployArgs(["scale", ...remote, "--memory", "1g", "--yes"])).toThrow("--memory is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["scale", ...flags(), "--memory", "1g", "--replicas", "1", "--yes"])).toThrow("--replicas 1 changes nothing");
    expect(() => parseDeployArgs(["scale", ...flags(), "--yes"])).toThrow("omega deploy scale --local-docker needs --memory, --cpus or --replicas");
    expect(() => parseDeployArgs(["sizes", ...flags(), "--memory", "1g"])).toThrow("--memory is for omega deploy --local-docker");
  });
});
