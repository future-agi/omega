// The runtime contract check for an omega installed from its package. The runtime that package builds carries the
// managed contract (7), so a managed local deploy (the default) builds it and serves from it, as an unmanaged one
// does. A package runtime an earlier omega labelled 5 is rebuilt into its own tag and refused under a named tag. A
// checkout deploy that needs contract 6 or more does not serve from a package-built runtime: it has no Node bridge child.
// Docker is a scripted fake; no image is built.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_RUNTIME_CONTRACT, DEFAULT_RUNTIME_IMAGE, MANAGED_REVISION_RUNTIME_CONTRACT, RUNTIME_CONTRACT, runtimeDockerfile } from "./dockerfile.js";
import { chooseRuntime, ensureRuntime } from "./local-runtime.js";
import { buildRuntimeImage } from "./runtime-image.js";
import { runtimeSource, type RuntimeSource } from "./runtime-source.js";
import type { DockerRunner } from "./docker-runner.js";

vi.mock("./runtime-image.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./runtime-image.js")>(), buildRuntimeImage: vi.fn(async () => undefined)
}));
vi.mock("./runtime-source.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./runtime-source.js")>(), runtimeSource: vi.fn()
}));

const PACKAGE: RuntimeSource = { kind: "package", root: "/opt/omega", name: "@omega/cli", version: "0.0.1", bin: "omega-launch.cjs" };
const CHECKOUT: RuntimeSource = { kind: "checkout", root: "/work/omega" };

interface Image { readonly contract: string; readonly source: "package" | "checkout"; readonly node?: string }

/** A Docker host whose runtime tag holds `before` (none: no such image), and `after` once the runtime is built. */
function host(before: Image | null, after: Image | null = before): { docker: DockerRunner; calls: string[][] } {
  let built = false;
  const calls: string[][] = [];
  vi.mocked(buildRuntimeImage).mockImplementation(async (options) => { built = true; return { image: options.image, source: PACKAGE }; });
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "image" && args[1] === "inspect") {
      const image = built ? after : before;
      if (image === null) return { code: 1, stdout: "[]", stderr: `Error: No such image: ${String(args[2])}` };
      const labels = { "org.omega.runtime": "serve", "org.omega.runtime.contract": image.contract, "org.omega.runtime.source": image.source };
      return { code: 0, stdout: JSON.stringify([{ Id: `sha256:${image.source}${image.contract}${built ? "b" : "a"}`, Config: { Labels: labels, Env: [`NODE_VERSION=${image.node ?? "22.23.5"}`] } }]), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { docker, calls };
}

const managed = (runtimeImage?: string) => ({ ...chooseRuntime(runtimeImage === undefined ? {} : { runtimeImage }), contract: MANAGED_REVISION_RUNTIME_CONTRACT });
/** A bridge project's choice: contract 5, which a checkout deploy raises to 6. */
const bridge = (runtimeImage?: string) => ({ ...chooseRuntime(runtimeImage === undefined ? {} : { runtimeImage }), contract: BRIDGE_RUNTIME_CONTRACT });

beforeEach(() => {
  vi.mocked(buildRuntimeImage).mockReset();
  vi.mocked(runtimeSource).mockReset();
  vi.mocked(runtimeSource).mockReturnValue(PACKAGE);
});

describe("the runtime contract of an omega installed from its package", () => {
  it("labels the package runtime with the managed contract and its source", () => {
    expect(RUNTIME_CONTRACT).toBe(MANAGED_REVISION_RUNTIME_CONTRACT);
    const dockerfile = runtimeDockerfile({ baseImage: "node:22-bookworm-slim", entry: "omega-launch.cjs", source: "package" });
    expect(dockerfile).toMatch(/^LABEL org\.omega\.runtime="serve" org\.omega\.runtime\.contract="7" org\.omega\.runtime\.source="package"$/m);
    // It claims no Node bridge child: the package ships none.
    expect(dockerfile).not.toContain("omega-bridge-node");
  });

  it("builds the package runtime for a managed deploy and serves from it", async () => {
    const lines: string[] = [];
    const { docker } = host(null, { contract: "7", source: "package" });
    await expect(ensureRuntime({ docker, choice: managed(), log: (line) => lines.push(line) }))
      .resolves.toMatchObject({ image: DEFAULT_RUNTIME_IMAGE, built: true, managedContract: true });
    expect(buildRuntimeImage).toHaveBeenCalledTimes(1);
    expect(lines).toContain(`Building the runtime image ${DEFAULT_RUNTIME_IMAGE} FROM node:22-bookworm-slim from this omega's own package (@omega/cli 0.0.1)`);
    expect(lines.join("\n")).not.toMatch(/--unmanaged|installed from its package/);
  });

  it("reuses a package runtime at the managed contract for a managed deploy", async () => {
    const { docker } = host({ contract: "7", source: "package" });
    await expect(ensureRuntime({ docker, choice: managed(), log: () => undefined }))
      .resolves.toMatchObject({ built: false, managedContract: true });
    expect(buildRuntimeImage).not.toHaveBeenCalled();
  });

  it("rebuilds its own tag when an earlier omega's package runtime is labelled 5", async () => {
    const lines: string[] = [];
    const { docker, calls } = host({ contract: "5", source: "package" }, { contract: "7", source: "package" });
    await expect(ensureRuntime({ docker, choice: managed(), log: (line) => lines.push(line) }))
      .resolves.toMatchObject({ built: true, managedContract: true });
    expect(buildRuntimeImage).toHaveBeenCalledWith(expect.objectContaining({ image: DEFAULT_RUNTIME_IMAGE, because: "outdated" }));
    expect(lines.some((line) => line.endsWith("(the one on this host was built for an older omega serve)"))).toBe(true);
    // The replaced runtime, one omega deploy built, is removed.
    expect(calls).toContainEqual(["image", "rm", "sha256:package5a"]);
  });

  it("refuses a named package runtime labelled 5 for a managed deploy, naming --rebuild-runtime", async () => {
    const { docker } = host({ contract: "5", source: "package" });
    await expect(ensureRuntime({ docker, choice: managed("acme/runtime:1"), log: () => undefined }))
      .rejects.toThrow(/acme\/runtime:1 was built for an older omega serve \(its org\.omega\.runtime\.contract label is below 7\).*--rebuild-runtime/);
    expect(buildRuntimeImage).not.toHaveBeenCalled();
  });

  it("refuses a rebuilt package runtime on a Node below 22.18 for a managed deploy", async () => {
    const { docker } = host(null, { contract: "7", source: "package", node: "22.17.0" });
    await expect(ensureRuntime({ docker, choice: managed(), log: () => undefined })).rejects.toThrow(/Node 22\.18 or newer/);
  });

  it("builds the package runtime for an unmanaged deploy", async () => {
    const { docker } = host(null, { contract: "7", source: "package" });
    await expect(ensureRuntime({ docker, choice: chooseRuntime({}), log: () => undefined })).resolves.toMatchObject({ image: DEFAULT_RUNTIME_IMAGE, built: true });
    expect(buildRuntimeImage).toHaveBeenCalledTimes(1);
  });
});

describe("a deploy from an Omega checkout and a package-built runtime", () => {
  beforeEach(() => { vi.mocked(runtimeSource).mockReturnValue(CHECKOUT); });

  it("rebuilds its own tag from the checkout for a bridge project", async () => {
    const lines: string[] = [];
    const { docker, calls } = host({ contract: "7", source: "package" }, { contract: "7", source: "checkout" });
    await expect(ensureRuntime({ docker, choice: bridge(), log: (line) => lines.push(line) })).resolves.toMatchObject({ built: true });
    expect(buildRuntimeImage).toHaveBeenCalledWith(expect.objectContaining({ image: DEFAULT_RUNTIME_IMAGE, because: "outdated" }));
    expect(lines.some((line) => line.endsWith("(the one on this host was built from an installed omega package)"))).toBe(true);
    expect(calls).toContainEqual(["image", "rm", "sha256:package7a"]);
  });

  it("rebuilds its own tag for a managed deploy as well", async () => {
    const { docker } = host({ contract: "7", source: "package" }, { contract: "7", source: "checkout" });
    await expect(ensureRuntime({ docker, choice: managed(), log: () => undefined })).resolves.toMatchObject({ built: true, managedContract: true });
    expect(buildRuntimeImage).toHaveBeenCalledTimes(1);
  });

  it("refuses a named package-built runtime, naming its source label and --rebuild-runtime", async () => {
    const { docker } = host({ contract: "7", source: "package" });
    await expect(ensureRuntime({ docker, choice: bridge("acme/runtime:1"), log: () => undefined }))
      .rejects.toThrow(/acme\/runtime:1 was built from an installed omega package \(its org\.omega\.runtime\.source label is package\).*--rebuild-runtime/);
    expect(buildRuntimeImage).not.toHaveBeenCalled();
  });

  it("serves an ordinary checkout deploy, which needs contract 4, from a package-built runtime", async () => {
    const { docker } = host({ contract: "7", source: "package" });
    await expect(ensureRuntime({ docker, choice: chooseRuntime({}), log: () => undefined })).resolves.toMatchObject({ built: false });
    expect(buildRuntimeImage).not.toHaveBeenCalled();
  });

  it("serves from a checkout-built runtime at the managed contract", async () => {
    const { docker } = host({ contract: "7", source: "checkout" });
    await expect(ensureRuntime({ docker, choice: managed(), log: () => undefined })).resolves.toMatchObject({ built: false, managedContract: true });
    expect(buildRuntimeImage).not.toHaveBeenCalled();
  });
});
