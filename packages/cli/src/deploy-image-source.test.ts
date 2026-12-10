import { afterEach, describe, expect, it, vi } from "vitest";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";

const REF = `registry.example/agent@sha256:${"a".repeat(64)}`;
const BASE = ["--local-docker", "--name", "image-test", "--image-uri", REF];
const REMOTE = ["--control-plane", "https://cp.example", "--token-file", "control.token"];
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
afterEach(() => vi.restoreAllMocks());

describe("control-plane image source CLI", () => {
  it("P17-C01 accepts a pinned remote image with a registry credential name and project settings", () => {
    expect(parseDeployArgs([...REMOTE, "--image-uri", REF, "--image-credential", "REGISTRY_AUTH", "--project", "project",
      "--name", "image-test", "--env", "SETTING=one", "--secret", "MODEL_KEY", "--no-studio"], "/work", {}))
      .toMatchObject({ target: "control-plane", imageUri: REF, imageCredential: "REGISTRY_AUTH", projectPath: "/work/project",
        tokenFile: "/work/control.token", name: "image-test", env: { SETTING: "one" }, secrets: ["MODEL_KEY"], studio: false });
  });

  it("P17-C01b selects the control plane by --region and keeps the pinned image and credential name", () => {
    const env = { OMEGA_DEPLOY_REGION_ENDPOINTS: JSON.stringify({ eu: "https://eu.cp.example" }) };
    const parsed = parseDeployArgs(["--region", "eu", "--token-file", "control.token", "--image-uri", REF, "--image-credential", "REGISTRY_AUTH"], "/work", env);
    expect(parsed).toMatchObject({ target: "control-plane", imageUri: REF, imageCredential: "REGISTRY_AUTH" });
    expect(String(parsed.controlPlane)).toContain("eu.cp.example");
  });

  it("P17-C02 leaves remote image credentials and the explicit deployment name optional", () => {
    const parsed = parseDeployArgs([...REMOTE, `--image-uri=${REF}`], "/work", {});
    expect(parsed).toMatchObject({ target: "control-plane", imageUri: REF, projectPath: "/work" });
    expect(parsed.name).toBeUndefined();
    expect(parsed).not.toHaveProperty("imageCredential");
  });

  it.each([REMOTE, BASE])("P17-C03 requires both a remote target and an image for a registry credential: %j", (...args) => {
    expect(() => parseDeployArgs([...args, "--image-credential", "REGISTRY_AUTH"], "/work", {}))
      .toThrow(/image-credential.*requires.*image-uri.*control-plane/i);
  });

  it.each(["bad name", "REGISTRY_AUTH=value", "OMEGA_SERVE_TOKEN"])("P17-C04 refuses invalid or reserved registry credential name %s", (name) => {
    let message = "";
    try { parseDeployArgs([...REMOTE, "--image-uri", REF, "--image-credential", name], "/work", {}); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/image-credential takes the NAME of a registry credential/);
    expect(message).not.toContain(name);
  });

  it.each(["agent:latest", `registry.example/agent@sha256:${"a".repeat(63)}`, `registry.example/agent@sha256:${"A".repeat(64)}`])(
    "P17-C05 refuses a remote image without an exact lowercase digest: %s", (image) => {
      expect(() => parseDeployArgs([...REMOTE, "--image-uri", image], "/work", {})).toThrow(/image-uri.*sha256/i);
    }
  );

  it.each([["--runtime-image", server.DEFAULT_RUNTIME_IMAGE], ["--base-image", "node:22-bookworm-slim"], ["--rebuild-runtime"]])(
    "P17-C06 refuses local build options for a pinned remote image: %j", (...flags) => {
      expect(() => parseDeployArgs([...REMOTE, "--image-uri", REF, ...flags], "/work", {})).toThrow(/image-uri.*cannot|image-uri.*incompatible/i);
    }
  );

  it("P17-C07 documents the remote image bundle and the operator-configured credential name", () => {
    expect(deployHelp()).toMatch(/image-credential.*registry credential.*control-plane operator/i);
    expect(deployHelp()).toMatch(/image-uri.*control-plane.*bundle/i);
  });

  it.each([undefined, "REGISTRY_AUTH"])("P17-C08 bundles the project and sends the remote image with credential %s, never to Docker", async (imageCredential) => {
    const project = await mkdtemp(path.join(tmpdir(), "omega-remote-image-cli-"));
    try {
      await cp(FIXTURE, project, { recursive: true });
      const local = vi.spyOn(server, "deployLocalDocker").mockRejectedValue(new Error("unexpected local Docker deployment"));
      const check = vi.spyOn(server, "checkDeployProject");
      const bundle = vi.spyOn(server, "bundleProject");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
        id: "image-1", name: "serve-fixture", revision: 1, status: "live", url: "https://image.example"
      }), { status: 201, headers: { "content-type": "application/json" } }));
      const out: string[] = []; const err: string[] = [];
      const code = await deployCommand(["--control-plane", "https://cp.example", "--project", project, "--image-uri", REF,
        ...(imageCredential === undefined ? [] : ["--image-credential", imageCredential]), "--json"], {
        print: line => out.push(line), printError: line => err.push(line),
        env: { OMEGA_CONTROL_PLANE_TOKEN: "synthetic-p17-control-token", REGISTRY_AUTH: "synthetic-p17-registry-value" }
      });
      expect(err).toEqual([]); expect(code).toBe(0);
      expect(check).toHaveBeenCalledWith(project); expect(bundle).toHaveBeenCalledWith(project);
      expect(local).not.toHaveBeenCalled(); expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(url).toBe("https://cp.example/workspace/deployments");
      const request = JSON.parse(String(init!.body));
      expect(request).toMatchObject({ kind: "image", image: REF, name: "serve-fixture", bundle: {
        format: "tar+gzip", contentSha256: bundle.mock.results[0]!.value.contentSha256
      } });
      expect(request.bundle.data.length).toBeGreaterThan(0);
      if (imageCredential === undefined) expect(request).not.toHaveProperty("imageCredential");
      else expect(request.imageCredential).toBe(imageCredential);
      expect(String(init!.body)).not.toContain("synthetic-p17-registry-value");
      expect(JSON.parse(out.join("\n"))).toMatchObject({ id: "image-1", status: "live" });
    } finally { await rm(project, { recursive: true, force: true }); }
  });

  it.each(["build", "dockerfile", "import", "cron", "frameworks"])("P17-C09 refuses a registry credential on subcommand %s before project or network I/O", async (action) => {
    const check = vi.spyOn(server, "checkDeployProject"); const fetchSpy = vi.spyOn(globalThis, "fetch");
    const err: string[] = [];
    expect(await deployCommand([action, "--image-credential", "REGISTRY_AUTH"], {
      print: () => undefined, printError: line => err.push(line), env: {}
    })).toBe(1);
    expect(err.join("\n")).toMatch(/image-credential.*new deploy/i);
    expect(check).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("deploy image source CLI", () => {
  it("C01 accepts a pinned image and documents state-directory semantics", () => {
    expect(parseDeployArgs([...BASE, "--project", "/state"])).toMatchObject({ imageUri: REF, projectPath: "/state", target: "local-docker" });
    expect(deployHelp()).toMatch(/image-uri/);
    expect(deployHelp()).toMatch(/state directory/i);
  });

  it.each([
    ["--local-docker", "--control-plane", "https://cp.example"],
    ["--control-plane", "https://cp.example", "--local-docker"]
  ])("C02 refuses conflicting targets before credential I/O: %j", (...target) => {
    const parse = () => parseDeployArgs([...target, "--name", "image-test", "--image-uri", REF]);
    expect(parse).toThrow(/image-uri.*local-docker|one target/i);
    expect(parse).not.toThrow(/Unknown omega deploy option/i);
  });

  it.each(["bundle", "status", "teardown", "logs", "rollback"])("C03 refuses image source with action %s", (action) => {
    const parse = () => parseDeployArgs([action, ...BASE]);
    expect(parse).toThrow(/image-uri.*deploy|image-uri.*new/i);
    expect(parse).not.toThrow(/Unknown omega deploy option/i);
  });

  it.each([
    ["--runtime-image", server.DEFAULT_RUNTIME_IMAGE], ["--base-image", "node:22-bookworm-slim"],
    ["--rebuild-runtime"], ["--out", "bundle.tar.gz"], ["--no-studio"], ["--keep-data"]
  ])("C04 refuses explicit build and unsupported flags even at default values: %j", (...flags) => {
    expect(() => parseDeployArgs([...BASE, ...flags])).toThrow(/image-uri.*cannot|image-uri.*incompatible/i);
  });

  it("C05 requires an explicit valid name and pinned digest", () => {
    expect(() => parseDeployArgs(["--local-docker", "--image-uri", REF])).toThrow(/image-uri.*name/i);
    expect(() => parseDeployArgs([...BASE, "--name", "Bad Name"])).toThrow(/name/i);
    expect(() => parseDeployArgs([...BASE, "--image-uri", "agent:latest"])).toThrow(/image-uri.*sha256/i);
  });

  it("C06 reaches the integrated deployer without inspecting a project and emits no invented bundle", async () => {
    const deploy = vi.spyOn(server, "deployLocalDocker").mockImplementation(async () => {
      // A runtime-shaped image receipt; do not require a new base export to collect the RED tests.
      return { name: "image-test", revision: 1, previousRevision: null, url: "http://127.0.0.1:18451", port: 18451,
        container: "omega-deploy-image-test-r1", image: REF, volume: "omega-deploy-image-test-data", tokenFile: "/state/token", studioUrl: null,
        entries: [{ id: "entry", status: "ready", error: null }], source: "image", imageOwnership: "caller" } as unknown as server.LocalDeployment;
    });
    const check = vi.spyOn(server, "checkDeployProject");
    const bundle = vi.spyOn(server, "bundleProject");
    const out: string[] = []; const err: string[] = [];
    expect(await deployCommand([...BASE, "--project", "/image-state-not-a-project", "--json"], {
      print: (line) => out.push(line), printError: (line) => err.push(line), env: {}
    })).toBe(0);
    expect(err).toEqual([]); expect(check).not.toHaveBeenCalled(); expect(bundle).not.toHaveBeenCalled();
    expect(deploy).toHaveBeenCalledWith(expect.objectContaining({ imageUri: REF, projectPath: "/image-state-not-a-project", name: "image-test" }));
    const passed = deploy.mock.calls[0]![0];
    for (const key of ["studio", "runtimeImage", "baseImage", "rebuildRuntime"]) expect(passed).not.toHaveProperty(key);
    const result = JSON.parse(out.join("\n"));
    expect(result).toMatchObject({ source: "image", imageOwnership: "caller", image: REF });
    expect(result).not.toHaveProperty("bundle"); expect(result).not.toHaveProperty("sbom");
  });

  it.each(["image", "project"] as const)("C08 current-null %s status gives source-appropriate recovery", async (source) => {
    const revision = { revision: 1, container: "omega-deploy-image-test-r1", image: REF,
      createdAt: "2026-01-01T00:00:00.000Z", status: "failed" as const,
      // Extra image facts are structural data; imports and the native control remain BASE-compatible.
      ...(source === "image" ? { source, imageOwnership: "caller" as const } : {}),
      ...(source === "project" ? { bundleSha256: "a", contentSha256: "b" } : {}) };
    const status = { record: { schema: "omega-local-deployment/1" as const, name: "image-test", prefix: "omega-deploy",
      port: 18451, volume: "omega-deploy-image-test-data", studio: true, current: null, revisions: [revision] },
      container: null, state: "none", url: "http://127.0.0.1:18451", health: null };
    // JSON models persisted input without claiming the BASE native record type supports image revisions.
    vi.spyOn(server, "localDockerStatus").mockResolvedValue(JSON.parse(JSON.stringify(status)));
    const out: string[] = []; const err: string[] = [];
    expect(await deployCommand(["status", "--local-docker", "--name", "image-test", "--project", process.cwd()], {
      print: (line) => out.push(line), printError: (line) => err.push(line), env: {}
    })).toBe(1);
    expect(err).toEqual([]);
    expect(out.join("\n")).toMatch(/no current local revision recorded/i);
    if (source === "image") {
      expect(out.join("\n")).toMatch(/teardown first|new name/i);
      expect(out.join("\n")).not.toMatch(/Deploy it again/i);
    } else expect(out[0]).toBe("image-test has no current local revision recorded. Deploy it again with omega deploy --local-docker.");
  });

  it("C09 a claim without a record gives recovery guidance for status and native deploy", async () => {
    const state = await mkdtemp(path.join(tmpdir(), "omega-image-claim-cli-"));
    try {
      const directory = path.join(state, ".omega", "deploy", "local", "image-test");
      await mkdir(directory, { recursive: true }); await writeFile(path.join(directory, "image-claim"), "", { flag: "wx" });
      vi.spyOn(server, "localDockerStatus").mockResolvedValue(undefined);
      const check = vi.spyOn(server, "checkDeployProject");
      const deploy = vi.spyOn(server, "deployLocalDocker");
      for (const action of [[], ["status"]]) {
        const lines: string[] = [];
        expect(await deployCommand([...action, "--local-docker", "--project", state, "--name", "image-test"], {
          print: line => lines.push(line), printError: line => lines.push(line), env: {}
        })).toBe(1);
        expect(lines.join("\n")).toMatch(/teardown first|new name/i);
        expect(lines.join("\n")).not.toMatch(/Deploy it with|Deploy it again/i);
      }
      expect(check).not.toHaveBeenCalled(); expect(deploy).not.toHaveBeenCalled();
    } finally { await rm(state, { recursive: true, force: true }); }
  });

  it("C07 rejects image build-mode and targetless requests without project, credentials or network", async () => {
    const check = vi.spyOn(server, "checkDeployProject"); const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const args of [["build", ...BASE], ["--image-uri", REF]]) {
      const err: string[] = [];
      expect(await deployCommand(args, { print: () => undefined, printError: (line) => err.push(line), env: {} })).toBe(1);
      expect(err.join("\n")).toMatch(/image-uri/);
      expect(err.join("\n")).not.toMatch(/Unknown .*option/i);
    }
    expect(check).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled();
  });
});
