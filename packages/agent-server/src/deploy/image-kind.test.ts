// Unit doubles verify wiring and revision identity, never deployed conformance or worker safety.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundleProject } from "./bundle.js";
import { DeploymentClient } from "./client.js";
import { deploymentIdempotencyKey, deploymentRequest } from "./control-plane.js";
import type { DockerRunner } from "./docker-runner.js";
import { DEFAULT_BASE_IMAGE } from "./dockerfile.js";
import { ensureRuntime } from "./local-runtime.js";
import { buildProjectImage } from "./local-images.js";
import { deployLocalDocker } from "./local-docker.js";
import { readLocalRecord } from "./local-record.js";

vi.mock("./local-runtime.js", () => ({
  chooseRuntime: () => ({ image: "runtime:test", contract: "5", ownTag: false }),
  ensureRuntime: vi.fn(async () => ({ image: "runtime:test", id: "sha256:runtime", nodeVersion: "22.0.0", built: false }))
}));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined),
  ensureDependencyImage: vi.fn(),
  projectBuildArgs: (image: string, context: string) => ["build", "--tag", image, context],
  readImageSbom: async () => ({ file: "synthetic-sbom.json", sha256: "b".repeat(64), runtimePackages: 1, projectPackages: 0 })
}));
vi.mock("./local-docker-ops.js", () => ({
  assertLocalNamespaceOwner: async () => "c".repeat(64),
  existingRevisions: async () => [],
  containerRunning: async () => true,
  containerAliveFirstTime: async () => true,
  loopbackBearerGate: async () => true,
  pruneUntaggedImages: async () => undefined,
  readTokenFile: () => "synthetic-unit-token"
}));
vi.mock("./health-wait.js", () => ({ waitForHealth: async () => ({ status: "ok" }) }));

const IMAGE = `registry.example.com/team/agent@sha256:${"a".repeat(64)}`;
let root: string;
let calls: string[][];
let docker: DockerRunner;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-image-kind-"));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    name: "container-agent", entries: [], bridge: { image: IMAGE, command: ["/opt/container-go/bridge"] }
  }));
  calls = [];
  // Containers the deployer starts keep the labels it gave them (--label), so a redeploy's live-container check
  // (refuseForeignLiveContainer) reads this deployment's own managed/prefix/name/owner/revision labels back.
  const containers = new Map<string, Record<string, string>>();
  docker = async (args) => {
    calls.push([...args]);
    if (args[0] === "run" && args.includes("--name")) {
      const labels: Record<string, string> = {};
      args.forEach((arg, at) => { if (arg === "--label") { const [key, ...value] = args[at + 1]!.split("="); labels[key!] = value.join("="); } });
      containers.set(args[args.indexOf("--name") + 1]!, labels);
    }
    if (args[0] === "container" && args[1] === "inspect" && args[2] === "--format" && args[3]?.startsWith('{"id"')) {
      const labels = containers.get(args.at(-1)!);
      if (labels !== undefined) return { code: 0, stdout: JSON.stringify({ id: createHash("sha256").update(args.at(-1)!).digest("hex"), labels }), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  vi.mocked(buildProjectImage).mockClear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    entries: [{ id: "agent", kind: "bridge", status: "ready", loadError: null }]
  }))));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

const options = () => ({ name: "container-agent", bundle: bundleProject(root), image: IMAGE, env: { SETTING: "one" }, secretRefs: ["MODEL_API_KEY"] });

describe("BYOC image create kind", () => {
  it("I1 carries the image kind, digest, bundle config and secret names", () => {
    const request = deploymentRequest(options());
    expect(request).toMatchObject({ kind: "image", image: IMAGE, env: { SETTING: "one" }, secretRefs: ["MODEL_API_KEY"] });
    expect(request.bundle.contentSha256).toBe(options().bundle.contentSha256);
  });

  it("I2 reuses one key for the same image and config but not for another digest", () => {
    const base = options();
    const request = deploymentRequest(base);
    expect(request).toMatchObject({ kind: "image" });
    const key = deploymentIdempotencyKey(request);
    expect(deploymentIdempotencyKey(deploymentRequest({ ...base }))).toBe(key);
    expect(deploymentIdempotencyKey(deploymentRequest({ ...base, image: IMAGE.replace(/a{64}$/, "b".repeat(64)) }))).not.toBe(key);
  });

  it("I3 the same digest does not erase settings, secret names, Studio or bundle changes", () => {
    const base = options();
    const request = deploymentRequest(base);
    expect(request).toMatchObject({ kind: "image" });
    const key = deploymentIdempotencyKey(request);
    for (const changed of [
      { ...base, env: { SETTING: "two" } }, { ...base, secretRefs: ["OTHER_KEY"] }, { ...base, studio: true },
      { ...base, bundle: { ...base.bundle, contentSha256: "d".repeat(64) } }
    ]) expect(deploymentIdempotencyKey(deploymentRequest(changed))).not.toBe(key);
  });

  it("I4 refuses an unpinned image before submitting a request", () => {
    expect(() => deploymentRequest({ ...options(), image: "agent:latest" })).toThrow(/digest|sha256/i);
  });

  it("I5 DeploymentClient forwards image identity and preserves the create idempotency key", async () => {
    const sent: RequestInit[] = [];
    const client = new DeploymentClient({
      baseUrl: "https://deploy.example", token: "synthetic-unit-control-token",
      fetch: async (_url, init) => {
        sent.push(init);
        return new Response(JSON.stringify({ id: "image-1", name: "container-agent", revision: 1, status: "live" }));
      }
    });
    const input = options();
    await client.create(input);
    await client.create(input);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(String(sent[0]!.body))).toMatchObject({ kind: "image", image: IMAGE });
    expect(new Headers(sent[0]!.headers).get("idempotency-key")).toBe(new Headers(sent[1]!.headers).get("idempotency-key"));
  });

  it("I6 leaves command-only project request identity unchanged", () => {
    const { image: _image, ...base } = options();
    const request = deploymentRequest(base);
    expect(request.kind).toBe("project");
    expect(request).not.toHaveProperty("image");
    expect(deploymentIdempotencyKey(request)).toBe(deploymentIdempotencyKey(deploymentRequest(base)));
  });
});

describe("BYOC local deployment identity", () => {
  const deploy = (env = { SETTING: "one" }) => deployLocalDocker({ projectPath: root, docker, port: 18129, env });

  it("L1 redeploying an unchanged digest and config creates no new image or container", async () => {
    const first = await deploy();
    const builds = vi.mocked(buildProjectImage).mock.calls.length;
    const runs = calls.filter((args) => args[0] === "run" && args.includes("--detach")).length;
    const second = await deploy();
    expect(second.revision).toBe(first.revision);
    expect(second.container).toBe(first.container);
    expect(vi.mocked(buildProjectImage).mock.calls).toHaveLength(builds);
    expect(calls.filter((args) => args[0] === "run" && args.includes("--detach"))).toHaveLength(runs);
    expect(readLocalRecord(root, "container-agent")?.revisions).toHaveLength(1);
  });

  it("L2 changing settings with the same digest makes a new revision", async () => {
    const first = await deploy();
    const second = await deploy({ SETTING: "two" });
    expect(second.revision).toBe(first.revision + 1);
    expect(second.previousRevision).toBe(first.revision);
    expect(readLocalRecord(root, "container-agent")?.revisions).toHaveLength(2);
  });

  it.each([
    ["L3a HTTP failure", () => new Response(JSON.stringify({ entries: [{ id: "agent", status: "ready", loadError: null }] }), { status: 500 })],
    ["L3b invalid JSON", () => new Response("not json")],
    ["L3c timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    ["L3d missing entries", () => new Response("{}")],
    ["L3e empty entries", () => new Response('{"entries":[]}')],
    ["L3f pending entry", () => new Response(JSON.stringify({ entries: [{ id: "agent", status: "loading", loadError: null }] }))],
    ["L3g ready entry with error", () => new Response(JSON.stringify({ entries: [{ id: "agent", status: "ready", loadError: {} }] }))],
    ["L3h null entry", () => new Response('{"entries":[null]}')],
    ["L3i invalid entry id", () => new Response(JSON.stringify({ entries: [{ id: 1, status: "ready", loadError: null }] }))],
    ["L3j null body", () => new Response("null")]
  ] as const)("%s replaces rather than reuses the revision", async (_id, response) => {
    const first = await deploy();
    vi.mocked(fetch).mockImplementationOnce(async () => response());
    const second = await deploy();
    expect(second.revision).toBe(first.revision + 1);
    expect(vi.mocked(buildProjectImage)).toHaveBeenCalledTimes(2);
    expect(readLocalRecord(root, "container-agent")?.revisions).toHaveLength(2);
  });

  it("L4 returns the validated reuse entries without fetching them twice", async () => {
    const first = await deploy();
    vi.mocked(fetch).mockClear();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ entries: [
      { id: "verified-agent", status: "ready", loadError: null }
    ] })));
    const second = await deploy();
    expect(second.revision).toBe(first.revision);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(second.entries).toEqual([{ id: "verified-agent", status: "ready", error: null }]);
  });

  it("L5 omitted and explicit default base reuse the same actual runtime identity", async () => {
    const first = await deploy();
    const second = await deployLocalDocker({ projectPath: root, docker, port: 18129,
      env: { SETTING: "one" }, baseImage: DEFAULT_BASE_IMAGE });
    expect(second.revision).toBe(first.revision);
    expect(vi.mocked(buildProjectImage)).toHaveBeenCalledTimes(1);
  });

  it.each(["POLICY_DENIED", "missing binary", "network unavailable"])(
    "L6 %s activation failure is not diagnosed as root-only", async (message) => {
      const brokenDocker: DockerRunner = async (args) => args[0] === "run"
        ? { code: 1, stdout: "", stderr: message } : docker(args);
      const failed = deployLocalDocker({ projectPath: root, docker: brokenDocker, port: 18129 });
      await expect(failed).rejects.toThrow(message);
      await expect(failed).rejects.not.toThrow(/root-only|requires root|must remain non-root/i);
    }
  );

  it("L7 changing effective secret values still makes a new revision", async () => {
    const input = { projectPath: root, docker, port: 18129 };
    const first = await deployLocalDocker({ ...input, secrets: { FIXTURE_SECRET: "synthetic-one" } });
    const second = await deployLocalDocker({ ...input, secrets: { FIXTURE_SECRET: "synthetic-two" } });
    expect(second.revision).toBe(first.revision + 1);
  });

  it("L8 changing actual runtime identity still makes a new revision", async () => {
    const first = await deploy();
    vi.mocked(ensureRuntime).mockResolvedValueOnce({ image: "runtime:test", id: "sha256:changed", nodeVersion: "22.0.0", built: false });
    const second = await deploy();
    expect(second.revision).toBe(first.revision + 1);
  });

  it("L9 changing effective Studio settings still makes a new revision", async () => {
    const first = await deploy();
    const second = await deployLocalDocker({ projectPath: root, docker, port: 18129, env: { SETTING: "one" }, studio: false });
    expect(second.revision).toBe(first.revision + 1);
  });
});
