// `omega deploy --local-docker` deploys a managed revision by default; `--unmanaged` is the only opt-out and
// `--managed` is a no-op alias. Cases that M1 (watch) and M2 (adopt never-managed) remove keep today's refusal.
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const record = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(),
  deployLocalDocker: vi.fn(),
  readLocalRecord: vi.fn(() => record.value)
}));
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), watch: vi.fn() }));
const server = await import("@omega/agent-server");
const { DEPLOY_FLAGS, deployCommand, deployHelp, localDockerOptions, parseDeployArgs } = await import("./deploy-command.js");

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };
const LIVE_URL = "http://127.0.0.1:43123";
const managedRecord = (generation: number) => ({
  port: 43123, current: 1, revisions: [{ revision: 1, status: "live" }], managed: { receipt: { committedAdmissionGeneration: generation } }
});
const flagHelp = (name: string) => DEPLOY_FLAGS.find((flag) => flag.names[0] === name)?.help ?? "";

function deployed(revision: number): import("@omega/agent-server").LocalDeployment {
  return {
    name: "demo", revision, previousRevision: revision === 1 ? null : revision - 1, url: LIVE_URL, port: 43123,
    container: `demo-r${revision}`, image: `demo:r${revision}`, volume: "demo-data",
    tokenFile: "/project/.omega/deploy/local/demo/token", studioUrl: null, runtimeImage: "runtime:test", runtimeBuilt: false,
    bundle: { files: 1, sha256: "a".repeat(64), contentSha256: "b".repeat(64), excluded: [] }, dependencies: null,
    sbom: { file: "/project/sbom.json", sha256: "c".repeat(64), runtimePackages: 0, projectPackages: 0 },
    entries: [{ id: "agent", status: "ready", error: null }]
  } as unknown as import("@omega/agent-server").LocalDeployment;
}
const io = () => ({ print: vi.fn<(line: string) => void>(), printError: vi.fn<(line: string) => void>(), env: {} });
const managedCalls = () => vi.mocked(server.deployLocalDocker).mock.calls.map(([options]) =>
  Object.hasOwn(options, "managedRevision") ? options.managedRevision : "unmanaged");

beforeEach(() => {
  record.value = undefined;
  vi.mocked(server.deployLocalDocker).mockReset();
  vi.mocked(server.checkDeployProject).mockReset().mockReturnValue({
    root: "/project", name: "demo", manifestPath: "/project/omega.agent.json", source: "init",
    entries: [{ id: "agent", kind: "agent", module: "agent.ts" }], thirdPartyDependencies: [],
    build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
  } as unknown as ReturnType<typeof server.checkDeployProject>);
});
afterEach(() => { record.value = undefined; vi.useRealTimers(); });

describe("omega deploy --local-docker is managed by default", () => {
  it("DEFAULT-IS-MANAGED: a plain local deploy asks the deployer for a managed revision with a front cutover, and help says it is the default", async () => {
    expect(localDockerOptions(parseDeployArgs(["--local-docker"]), resolved).managedRevision).toEqual({ frontCutover: true, expectedAdmissionGeneration: 0 });
    record.value = managedRecord(4);
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--port", "43124"]), resolved).managedRevision).toEqual({ frontCutover: true, expectedAdmissionGeneration: 4 });
    record.value = undefined;
    vi.mocked(server.deployLocalDocker).mockResolvedValueOnce(deployed(1));
    expect(await deployCommand(["--local-docker", "--project", "/project"], io())).toBe(0);
    expect(managedCalls()).toEqual([{ frontCutover: true, expectedAdmissionGeneration: 0 }]);
    expect(flagHelp("--managed")).not.toContain("off unless given");
    expect(flagHelp("--managed")).toContain("the default");
    expect(deployHelp()).toContain("--unmanaged");
  });

  it("UNMANAGED-OPT-OUT: --unmanaged takes the stop-then-start path, alone of the two, and only for a local deploy", async () => {
    const options = localDockerOptions(parseDeployArgs(["--local-docker", "--unmanaged"]), resolved);
    expect(Object.hasOwn(options, "managedRevision")).toBe(false);
    // An unmanaged deployment's record is not checked for a managed generation.
    record.value = { port: 43123, current: 1, revisions: [{ revision: 1, status: "live" }] };
    expect(Object.hasOwn(localDockerOptions(parseDeployArgs(["--local-docker", "--unmanaged"]), resolved), "managedRevision")).toBe(false);
    vi.mocked(server.deployLocalDocker).mockResolvedValueOnce(deployed(2));
    expect(await deployCommand(["--local-docker", "--unmanaged", "--project", "/project"], io())).toBe(0);
    expect(managedCalls()).toEqual(["unmanaged"]);
    expect(() => parseDeployArgs(["--local-docker", "--managed", "--unmanaged"])).toThrow("Choose --managed or --unmanaged, not both.");
    expect(() => parseDeployArgs(["--control-plane", "https://cp.example", "--token-file", "t", "--unmanaged"])).toThrow("--unmanaged is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["teardown", "--local-docker", "--unmanaged"])).toThrow("--unmanaged is for omega deploy --local-docker");
    expect(parseDeployArgs(["--local-docker", "--unmanaged", "--watch"])).toMatchObject({ watch: true });
    expect(DEPLOY_FLAGS.find((flag) => flag.names[0] === "--unmanaged")?.value).toBeUndefined();
    expect(flagHelp("--unmanaged")).toMatch(/stop|old revision/);
  });

  it("MANAGED-ALIAS-NOOP: --managed parses and deploys exactly as no flag", () => {
    for (const value of [undefined, managedRecord(2)]) {
      record.value = value;
      expect(parseDeployArgs(["--local-docker", "--managed"])).toEqual(parseDeployArgs(["--local-docker"]));
      expect(localDockerOptions(parseDeployArgs(["--local-docker", "--managed"]), resolved))
        .toEqual(localDockerOptions(parseDeployArgs(["--local-docker"]), resolved));
    }
    expect(flagHelp("--managed")).toMatch(/no-op|alias|already the default/);
  });

  it("FIRST-DEPLOY-MANAGED-RECORD: a first plain deploy starts managed at generation 0, and its managed record drives the next plain deploy", async () => {
    vi.mocked(server.deployLocalDocker)
      .mockImplementationOnce(async () => { record.value = managedRecord(1); return deployed(1); })
      .mockImplementationOnce(async () => { record.value = managedRecord(2); return deployed(2); });
    expect(await deployCommand(["--local-docker", "--project", "/project"], io())).toBe(0);
    expect(await deployCommand(["--local-docker", "--project", "/project"], io())).toBe(0);
    expect(managedCalls()).toEqual([{ frontCutover: true, expectedAdmissionGeneration: 0 }, { frontCutover: true, expectedAdmissionGeneration: 1 }]);
  });

  it("an --image-uri local deploy keeps its own image path, not a managed revision", async () => {
    const image = `example.invalid/agent@sha256:${"a".repeat(64)}`;
    expect(Object.hasOwn(parseDeployArgs(["--local-docker", "--image-uri", image, "--name", "demo"]), "managed")).toBe(false);
    vi.mocked(server.deployLocalDocker).mockResolvedValueOnce(deployed(1));
    expect(await deployCommand(["--local-docker", "--image-uri", image, "--name", "demo", "--project", "/project"], io())).toBe(0);
    expect(managedCalls()).toEqual(["unmanaged"]);
  });

  // Composed with M1 (--watch takes --managed): a plain --watch is accepted and every redeploy is managed.
  it("a plain --local-docker --watch is accepted and managed by default; --unmanaged --watch stays stop-then-start", () => {
    expect(parseDeployArgs(["--local-docker", "--watch"])).toMatchObject({ watch: true, managed: true });
    const plain = parseDeployArgs(["--local-docker", "--watch", "--unmanaged"]);
    expect(plain).toMatchObject({ watch: true, unmanaged: true });
    expect(Object.hasOwn(plain, "managed") && plain.managed === true).toBe(false);
  });

  // Composed with M2 (adoption): a plain deploy over a live never-managed deployment is adopted at generation 0, not refused.
  it("a plain deploy over a live never-managed deployment is adopted as managed at generation 0", () => {
    record.value = { port: 43123, current: 1, revisions: [{ revision: 1, status: "live" }] };
    expect(localDockerOptions(parseDeployArgs(["--local-docker"]), resolved)).toMatchObject({ managedRevision: { expectedAdmissionGeneration: 0 } });
  });
});

