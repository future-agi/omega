import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dockerfile from "./dockerfile.js";
import { withBridgeRuntime } from "./image-build.js";
import { chooseRuntime, ensureRuntime, type RuntimeChoice } from "./local-runtime.js";
import { buildRuntimeImage } from "./runtime-image.js";
import * as sources from "./runtime-source.js";

vi.mock("./runtime-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./runtime-source.js")>();
  return { ...actual, runtimeSource: vi.fn(), stagingParent: vi.fn(), stageRuntime: vi.fn() };
});

// A new export is looked up at assertion time: the old source must still collect and type-check.
const exported = dockerfile as unknown as Record<string, unknown>;
type SourceKind = "checkout" | "package";
type DockerRunner = Parameters<typeof ensureRuntime>[0]["docker"];
const NODE_ENTRY: Record<SourceKind, string> = {
  checkout: "node_modules/@omega/studio-adapter-bridge/dist/node_runtime/runtime.mjs",
  package: "node_runtime/runtime.mjs"
};
const scratch = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
let root: string;
let source: sources.RuntimeSource;
let omitNodeEntry: boolean;
let stagedTargets: string[];

function put(file: string, text = "export {};\n"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

beforeEach(() => {
  vi.clearAllMocks();
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(path.join(scratch, "node-runtime-image-test-"));
  source = { kind: "checkout", root };
  omitNodeEntry = false;
  stagedTargets = [];
  vi.mocked(sources.runtimeSource).mockImplementation(() => source);
  vi.mocked(sources.stagingParent).mockImplementation(() => root);
  vi.mocked(sources.stageRuntime).mockImplementation(async (selected, target) => {
    stagedTargets.push(target);
    put(path.join(target, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.0" }));
    put(path.join(target, sources.runtimeEntry(selected)));
    if (selected.kind === "checkout") {
      put(path.join(target, "node_modules/@omega/agent-server/dist/index.js"));
      put(path.join(target, "node_modules/@omega/studio/dist/index.js"));
    }
    if (!omitNodeEntry) put(path.join(target, NODE_ENTRY[selected.kind]));
    // The staging guard is about the runtime entry; the real import smoke belongs to the image proof.
    const directory = path.dirname(NODE_ENTRY[selected.kind]);
    put(path.join(target, directory, "registry.js"));
    put(path.join(target, directory, "registry.mjs"));
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function selectSource(kind: SourceKind): void {
  source = kind === "checkout" ? { kind, root }
    : { kind, root, name: "@futureagi/omega", version: "0.0.0", bin: "omega-launch.cjs" };
}

interface Snapshot { readonly version: string | null; readonly contract?: string; readonly id?: string }
function boundedDocker(before: Snapshot | null, after?: Snapshot) {
  let inspections = 0;
  let builds = 0;
  const calls: string[][] = [];
  const dockerfiles: string[] = [];
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "image" && args[1] === "inspect") {
      inspections += 1;
      expect(inspections).toBeLessThanOrEqual(2);
      const snapshot = inspections === 1 ? before : after;
      expect(snapshot, "a rebuild must have an explicit read-back snapshot").not.toBeUndefined();
      if (snapshot == null) return { code: 1, stdout: "", stderr: "No such image" };
      return { code: 0, stderr: "", stdout: JSON.stringify([{
        Id: snapshot.id ?? (inspections === 1 ? "sha256:before" : "sha256:after"),
        Config: {
          Labels: { [dockerfile.RUNTIME_IMAGE_LABEL]: "serve", [dockerfile.RUNTIME_CONTRACT_LABEL]: snapshot.contract ?? "6" },
          Env: snapshot.version === null ? [] : [`NODE_VERSION=${snapshot.version}`]
        }
      }]) };
    }
    if (args[0] === "build") {
      builds += 1;
      expect(builds).toBe(1);
      dockerfiles.push(readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8"));
      return { code: 0, stdout: "built fixture", stderr: "" };
    }
    if (args[0] === "image" && args[1] === "rm") return { code: 0, stdout: "", stderr: "" };
    throw new Error("Unexpected Docker operation in bounded fixture");
  };
  return { docker, calls, dockerfiles };
}

function choice(overrides: Partial<RuntimeChoice> = {}): RuntimeChoice {
  return { image: "omega-serve-runtime:local", baseImage: "node:22-bookworm-slim", ownTag: true, contract: "6", ...overrides };
}
const log = () => undefined;
const buildCalls = (calls: string[][]) => calls.filter((args) => args[0] === "build");

function assertStagingRemoved(): void {
  expect(stagedTargets).toHaveLength(1);
  expect(existsSync(path.dirname(stagedTargets[0]!))).toBe(false);
}

// Only Dockerfile output is inspected as text. Staging, image inspection, version selection and rebuilding
// execute the production functions with bounded Docker replies and a filesystem-producing stageRuntime mock.
describe("Node bridge runtime image", () => {
  it("advertises the Node bridge contract without changing older contracts", () => {
    expect(dockerfile.RUNTIME_CONTRACT).toBe("7");
    expect(dockerfile.BRIDGE_RUNTIME_CONTRACT).toBe("5");
    expect(dockerfile.NON_ROOT_RUNTIME_CONTRACT).toBe("4");
    expect(dockerfile.BUILD_KEY_RUNTIME_CONTRACT).toBe("3");
    expect(dockerfile.TOKEN_DIGEST_RUNTIME_CONTRACT).toBe("2");
  });

  it.each(["checkout", "package"] as const)("binds the compiled Node entry for %s", (kind) => {
    const entry = exported["nodeBridgeRuntimeEntry"] as ((source: SourceKind) => string) | undefined;
    expect(typeof entry).toBe("function");
    expect(entry!(kind)).toBe(NODE_ENTRY[kind]);
  });

  it.each(["checkout"] as const)("launches and smoke-checks the %s Node bridge without starting a server", (kind) => {
    const text = dockerfile.runtimeDockerfile({ baseImage: "node:22-bookworm-slim", source: kind,
      entry: kind === "checkout" ? "dist/index.js" : "omega-launch.cjs" });
    expect(text).toContain(`exec node /srv/omega/${NODE_ENTRY[kind]} "$@"`);
    expect(text).toMatch(/>\s*\/usr\/local\/bin\/omega-bridge-node\b/);
    expect(text).toMatch(/chmod\s+0?755\s+\/usr\/local\/bin\/omega-bridge-node\b/);
    expect(text.indexOf("/usr/local/bin/omega-bridge-node")).toBeLessThan(text.indexOf("USER node"));
    expect(text).toContain("COPY omega/ /srv/omega/");
    expect(text).toContain("chmod -R a+rX,go-w /srv/omega");
    expect(text).not.toMatch(/COPY --chown|chown[^\n]*(?:\/srv\/omega|\/usr\/local\/bin\/omega-bridge-node)/);
    const instructions = text.replace(/\\\n/g, " ").split("\n");
    const nodeUser = instructions.lastIndexOf("USER node");
    expect(nodeUser).toBeGreaterThan(-1);
    expect(instructions.filter((line) => line.startsWith("USER ")).at(-1)).toBe("USER node");
    const smoke = instructions.slice(nodeUser + 1).filter((line) => line.startsWith("RUN ")).join("\n");
    expect(smoke).toMatch(/process\.(?:versions\.node|version)/);
    expect(smoke).toMatch(/\b22\b/);
    expect(smoke).toMatch(/\b18\b/);
    expect(smoke).toMatch(/import\s*\(/);
    expect(smoke).toMatch(/registry[^\s'";)]*\.(?:m?js)/);
    expect(smoke).not.toContain("omega-bridge-node");
    expect(smoke).not.toMatch(/import\([^)]*runtime\.mjs/);
    expect(smoke).not.toMatch(/omega serve(?! --help)/);
    expect(text).toContain('org.omega.runtime.contract="7"');
    expect(text).toContain(`org.omega.runtime.source="${kind}"`);
  });

  it.each(["checkout"] as const)("refuses a missing %s Node entry before Docker build and removes staging", async (kind) => {
    selectSource(kind);
    omitNodeEntry = true;
    const fake = boundedDocker(null);
    await expect(buildRuntimeImage({ docker: fake.docker, image: "test-runtime:local", baseImage: "node:22-bookworm-slim" }))
      .rejects.toThrow(/node_runtime\/runtime\.mjs/);
    expect(buildCalls(fake.calls)).toHaveLength(0);
    assertStagingRemoved();
  });

  it.each(["checkout"] as const)("builds a bound %s Node entry and removes staging", async (kind) => {
    selectSource(kind);
    const fake = boundedDocker(null);
    await expect(buildRuntimeImage({ docker: fake.docker, image: "test-runtime:local", baseImage: "node:22-bookworm-slim" }))
      .resolves.toEqual({ image: "test-runtime:local", source });
    expect(buildCalls(fake.calls)).toHaveLength(1);
    expect(fake.dockerfiles[0]).toContain(`exec node /srv/omega/${NODE_ENTRY[kind]}`);
    assertStagingRemoved();
  });
});

describe("Node version requirements for bridge images", () => {
  it("builds a packaged runtime at the managed contract without claiming Node child assets", async () => {
    selectSource("package");
    omitNodeEntry = true;
    const fake = boundedDocker(null);
    await expect(buildRuntimeImage({ docker: fake.docker, image: "test-runtime:local", baseImage: "node:22-bookworm-slim" }))
      .resolves.toEqual({ image: "test-runtime:local", source });
    expect(fake.dockerfiles[0]).toContain('org.omega.runtime.contract="7"');
    expect(fake.dockerfiles[0]).not.toContain("omega-bridge-node");
    expect(fake.dockerfiles[0]).not.toContain("node_runtime");
    assertStagingRemoved();
  });

  it.each(["5"])("refreshes a checkout bridge runtime at old contract %s", async (contract) => {
    const fake = boundedDocker({ version: "22.18.0", contract }, { version: "22.18.0", contract: "6" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ contract }), log }))
      .resolves.toMatchObject({ built: true, nodeVersion: "22.18.0" });
    expect(buildCalls(fake.calls)).toHaveLength(1);
    assertStagingRemoved();
  });

  it.each(["22.17.9", "22.0.0", "20.19.0"])("rebuilds its own current-contract image running Node %s", async (version) => {
    const fake = boundedDocker({ version }, { version: "22.18.0" });
    const result = await ensureRuntime({ docker: fake.docker, choice: choice(), log });
    expect(result).toMatchObject({ built: true, nodeVersion: "22.18.0", id: "sha256:after" });
    expect(buildCalls(fake.calls)).toHaveLength(1);
    expect(fake.calls.filter((args) => args[0] === "image" && args[1] === "inspect")).toHaveLength(2);
    assertStagingRemoved();
  });

  it.each(["22.17.9", "20.19.0"])("refuses a named Node %s image with a rebuild instruction", async (version) => {
    const fake = boundedDocker({ version });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ image: "caller-runtime:local", ownTag: false }), log }))
      .rejects.toThrow(/--rebuild-runtime/);
    expect(buildCalls(fake.calls)).toHaveLength(0);
  });

  it.each([null, "", "unknown", "22", "22.18", "22.18.0oops", "22.18.0-rc.1"])("does not accept unknown or malformed Node version %s", async (version) => {
    const fake = boundedDocker({ version });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ image: "caller-runtime:local", ownTag: false }), log }))
      .rejects.toThrow(/--rebuild-runtime/);
    expect(buildCalls(fake.calls)).toHaveLength(0);
  });

  it("rebuilds its own image when the Node version is unknown", async () => {
    const fake = boundedDocker({ version: null }, { version: "22.18.0" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice(), log }))
      .resolves.toMatchObject({ built: true, nodeVersion: "22.18.0" });
    expect(buildCalls(fake.calls)).toHaveLength(1);
    assertStagingRemoved();
  });

  it("keeps the Node minor floor for contracts above six", async () => {
    const fake = boundedDocker({ version: "22.17.9", contract: "7" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ contract: "7", ownTag: false }), log }))
      .rejects.toThrow(/--rebuild-runtime/);
    expect(buildCalls(fake.calls)).toHaveLength(0);
  });

  it.each(["22.18.0", "22.19.1", "24.0.0"])("reuses a current-contract Node %s image", async (version) => {
    const fake = boundedDocker({ version });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice(), log }))
      .resolves.toMatchObject({ built: false, nodeVersion: version, id: "sha256:before" });
    expect(buildCalls(fake.calls)).toHaveLength(0);
    expect(sources.stageRuntime).not.toHaveBeenCalled();
  });

  it("builds a fresh missing image and checks the resulting version", async () => {
    const fake = boundedDocker(null, { version: "22.18.0" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice(), log }))
      .resolves.toMatchObject({ built: true, nodeVersion: "22.18.0" });
    expect(buildCalls(fake.calls)).toHaveLength(1);
    assertStagingRemoved();
  });

  it("allows an explicit rebuild of a caller-named old-minor image", async () => {
    const fake = boundedDocker({ version: "22.17.9" }, { version: "22.18.0" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ image: "caller-runtime:local", ownTag: false }), rebuild: true, log }))
      .resolves.toMatchObject({ built: true, nodeVersion: "22.18.0" });
    expect(buildCalls(fake.calls)).toHaveLength(1);
    expect(fake.calls.some((args) => args[0] === "image" && args[1] === "rm")).toBe(false);
  });

  it.each(["22.17.9", null, "unknown"])("refuses an explicitly rebuilt image whose Node version is %s", async (version) => {
    const fake = boundedDocker({ version: "22.17.9" }, { version });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice(), rebuild: true, log })).rejects.toThrow(/Node/);
    expect(buildCalls(fake.calls)).toHaveLength(1);
    expect(fake.calls.filter((args) => args[0] === "image" && args[1] === "inspect")).toHaveLength(2);
    assertStagingRemoved();
  });

  it("rejects a rebuilt image below the required checkout contract", async () => {
    const fake = boundedDocker({ version: "22.18.0", contract: "5" }, { version: "22.18.0", contract: "5" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice(), rebuild: true, log }))
      .rejects.toThrow(/contract/i);
    expect(buildCalls(fake.calls)).toHaveLength(1);
  });

  it.each(["22.17.9", null])("preserves non-bridge contract-4 behavior for Node version %s without a requested major", async (version) => {
    const fake = boundedDocker({ version, contract: "4" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ contract: "4" }), log }))
      .resolves.toMatchObject({ built: false, nodeVersion: version });
    expect(buildCalls(fake.calls)).toHaveLength(0);
  });

  it.each(["22.17.9", null])("keeps packaged generic bridge contract-5 behavior for Node %s", async (version) => {
    selectSource("package");
    const fake = boundedDocker({ version, contract: "5" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ contract: "5" }), log }))
      .resolves.toMatchObject({ built: false, nodeVersion: version });
    expect(buildCalls(fake.calls)).toHaveLength(0);
  });

  it("keeps the requested Node major check for older packaged contracts", async () => {
    selectSource("package");
    const fake = boundedDocker({ version: "22.18.0", contract: "4" });
    await expect(ensureRuntime({ docker: fake.docker, choice: choice({ contract: "4", ownTag: false, node: 24 }), log }))
      .rejects.toThrow(/--rebuild-runtime/);
    expect(buildCalls(fake.calls)).toHaveLength(0);
  });

  it.each([22, 24])("preserves the default Node %s image and base selection", (node) => {
    expect(chooseRuntime({ node })).toMatchObject({
      node, ownTag: true, contract: "4", baseImage: `node:${node}-bookworm-slim`,
      image: node === 22 ? "omega-serve-runtime:local" : "omega-serve-runtime:local-node24"
    });
  });

  it("keeps the generic bridge contract separate from checkout image refresh", () => {
    const selected = chooseRuntime({ node: 24 });
    expect(withBridgeRuntime(selected, {})).toBe(selected);
    expect(withBridgeRuntime(selected, { bridge: true })).toEqual({ ...selected, contract: "5" });
    const newer = { ...selected, contract: "7" };
    expect(withBridgeRuntime(newer, { bridge: true })).toBe(newer);
  });
});
