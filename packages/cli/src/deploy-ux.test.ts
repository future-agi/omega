import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { resolveSubcommandHelp } from "./cli-subcommand-help.js";
import { DEPLOY_PREVIEW_DISCLOSURE } from "./deploy-remote.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  localDockerStatus: vi.fn(), teardownLocalDocker: vi.fn(), deployLocalDocker: vi.fn()
}));
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const BASE = "https://cp.example/omega/";
const NOTICE = "No new access token was returned. Any existing token file for this deployment is unchanged. Check your control plane's token-rotation instructions before requesting a new token.";
const roots: string[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (s: string) => { out.push(s); }, printError: (s: string) => { err.push(s); }, env: {} } };
}
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-deploy-ux-")));
  roots.push(root);
  const project = path.join(root, "project"), tokenFile = path.join(root, "control plane's token");
  await cp(FIXTURE, project, { recursive: true });
  await writeFile(tokenFile, "synthetic-control-plane-credential\n", { mode: 0o600 });
  return { root, project, tokenFile, flags: ["--project", project, "--control-plane", BASE, "--token-file", tokenFile, "--name", "sample"] };
}
async function localRecord(project: string, name = "sample") {
  const directory = path.join(project, ".omega/deploy/local", name);
  const record: NonNullable<Awaited<ReturnType<typeof server.localDockerStatus>>>["record"] = {
    schema: "omega-local-deployment/1", name, prefix: server.DEFAULT_RESOURCE_PREFIX, port: 3000,
    volume: "fixture-data", studio: false, current: 1,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", bundleSha256: "fixture", contentSha256: "fixture", createdAt: "2026-10-31T00:00:00Z", status: "live" }]
  };
  await mkdir(directory, { recursive: true });
  const recordFile = path.join(directory, "deployment.json"), tokenFile = path.join(directory, "token");
  await writeFile(recordFile, JSON.stringify(record));
  await writeFile(tokenFile, "a".repeat(43), { mode: 0o600 });
  return { recordFile, tokenFile };
}
// Teardown inspects each namespace resource's project-owner label, then removes only the container and
// image IDs it checked. Real deploys stamp that label; keep it literal so this file compiles against BASE.
const OWNER_LABEL = "org.omega.deploy.owner";
/** The token file a scripted teardown report names as removed. */
const REPORTED_TOKEN = "/fixture/.omega/deploy/local/sample/token";
const CONTAINER_ID = "c".repeat(64);
const IMAGE_ID = `sha256:${"e".repeat(64)}`;
/** Docker's identity answers for the fixture resources, as deployed from the realpath `ownerRoot`. */
function ownedInspection(args: readonly string[], ownerRoot: string, name = "sample"): string | undefined {
  const labels = { "org.omega.deploy.prefix": server.DEFAULT_RESOURCE_PREFIX, "org.omega.deploy.name": name,
    [OWNER_LABEL]: createHash("sha256").update(ownerRoot).digest("hex") };
  if (args[0] === "container" && args[1] === "inspect" && args.at(-1) === "fixture-r1") return JSON.stringify({ id: CONTAINER_ID, labels });
  if (args[0] === "volume" && args[1] === "inspect" && args.at(-1) === "fixture-data") return JSON.stringify({ createdAt: "2026-10-31T00:00:00Z", labels });
  if (args[0] === "image" && args[1] === "inspect" && args.at(-1) === IMAGE_ID) return JSON.stringify({ id: IMAGE_ID, labels, tags: ["fixture:r1"] });
  return undefined;
}
/** With `ownerRoot`, Docker holds one container and run-store volume that the project at `ownerRoot` deployed. */
async function realTeardown(ownerRoot?: string) {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  let containers = ownerRoot !== undefined ? "fixture-r1\n" : "", volumes = ownerRoot !== undefined ? "fixture-data\n" : "";
  const docker = vi.fn(async (args: readonly string[]) => {
    let stdout = "";
    if (args[0] === "container" && args[1] === "ls") stdout = containers;
    else if (args[0] === "volume" && args[1] === "ls") stdout = volumes;
    else if (args[1] === "inspect" && ownerRoot !== undefined) stdout = ownedInspection(args, ownerRoot) ?? "";
    else if (args[0] === "rm") containers = "";
    else if (args[0] === "volume" && args[1] === "rm") volumes = "";
    return { code: 0, stdout, stderr: "" };
  });
  vi.mocked(server.teardownLocalDocker).mockImplementation((options) => actual.teardownLocalDocker({ ...options, docker }));
  return docker;
}
function response(status = "live", extra: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ id: "dep-1", name: "sample", revision: 2, status, url: "https://served.example", studioUrl: null, message: null, ...extra }));
}
const quoted = (s: string) => `'${s.split("'").join("'\\''")}'`;

describe("F11 approved deploy output", () => {
  it.each(["bundle", "status", "teardown"])("routes %s help to the full deploy page without inspecting a project", async (action) => {
    const reference = `omega deploy\nomega deploy ${action} --local-docker`;
    expect(resolveSubcommandHelp(["deploy", action, "-h"], reference)).toBeUndefined();
    const c = capture();
    expect(await deployCommand([action, "--project", "/not-a-project", "-h"], c.io)).toBe(0);
    // Round 7 (S15): teardown's -h is its own page (deploy-command-help.ts); bundle and status keep the full page.
    expect(c.out).toEqual([action === "teardown" ? (await import("./deploy-command-help.js")).teardownHelp() : deployHelp()]);
  });
  it("pins the self-hosted disclosure and its on-by-default line under control-plane", () => {
    expect(createHash("sha256").update(DEPLOY_PREVIEW_DISCLOSURE + "\n").digest("hex")).toBe("86ff47ffe9b3311f765e8bab4e8219c816d0badec277468fa785188d980176c0");
    const help = deployHelp();
    for (const old of ["OFF by default", "is a preview", "explicit operator opt-in"]) expect(help).not.toContain(old);
    const block = ["If your control plane runs Omega's self-hosted Deployments:", DEPLOY_PREVIEW_DISCLOSURE,
      "At EE 6fb08253 or later it is on if Docker answers at boot (OMEGA_WORKSPACE_DEPLOYMENTS=0 turns it off), as are region, scaling and sizes.",
      "Redeploy/rollback may interrupt service; no zero-downtime guarantee."];
    const section = help.slice(help.indexOf("  --control-plane"), help.indexOf("  omega deploy bundle"));
    for (const line of block) expect(section.split("\n").map((s) => s.trim())).toContain(line);
    expect(help.split(DEPLOY_PREVIEW_DISCLOSURE)).toHaveLength(2);
    expect(help.split("\n")).toContain("  omega deploy teardown --local-docker    remove a local deployment, including deployment-built images, stored runs and access token: asks first (a preview of what goes), or needs --yes; --keep-data keeps the data");
    expect(help).toContain("teardown: keep deployment-built images, the run store volume and the token");
  });
  it.each([undefined, null, ""])("prints the approved absent-token note last (%s)", async (accessToken) => {
    const f = await fixture(), c = capture();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live", { accessToken, studioUrl: "https://studio.example" }));
    expect(await deployCommand(f.flags, c.io)).toBe(0);
    expect(c.out.slice(-2)).toEqual(["  Open in Studio  https://studio.example", `  ${NOTICE}`]);
  });
  it("prints the failure before the saved-token path, without printing credentials", async () => {
    const f = await fixture(), c = capture();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response("failed", { message: "build failed", accessToken: "synthetic-create-only-credential" }));
    expect(await deployCommand([...f.flags, "--json"], c.io)).toBe(1);
    expect(c.err).toHaveLength(3);
    expect(c.err[0]).toBe("Deployment dep-1 revision 2 failed: build failed");
    expect(c.err[1]).toMatch(/^Deployment access token saved to \/.*\/sample\/dep-1\/token\.$/);
    expect(c.err[2]).toBe("Deployment: https://served.example");
    expect(c.out).toEqual([]);
    expect(c.err.join("\n").includes("synthetic-create-only-credential")).toBe(false);
  });
  for (const action of ["deploy", "status", "teardown"]) {
    it.each([["missing", "file not found"], ["unreadable", "not readable"], ["empty", "file is empty"]])(`${action} token-file %s uses exact approved error`, async (kind, reason) => {
      const f = await fixture(), c = capture();
      await rm(f.tokenFile);
      if (kind === "unreadable") await mkdir(f.tokenFile);
      if (kind === "empty") await writeFile(f.tokenFile, " \n\t");
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
      expect(await deployCommand([...(action === "deploy" ? [] : [action]), ...f.flags, ...(action === "teardown" ? ["--yes"] : [])], c.io)).toBe(1);
      expect(c.err).toEqual([`Could not read --token-file ${f.tokenFile}: ${reason}. Pass the file that holds the control plane's token.`]);
      expect(fetch).not.toHaveBeenCalled();
    });
  }
  for (const status of ["queued", "building", "deploying"]) {
    it.each([undefined, "3"])(`timeout ${status} names the selected name, original connection and configured seconds (%s)`, async (seconds) => {
      const f = await fixture(), c = capture();
      vi.useFakeTimers();
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => response(status, { url: null }));
      const result = deployCommand([...f.flags, ...(seconds === undefined ? [] : ["--timeout", seconds])], c.io);
      await vi.runAllTimersAsync();
      expect(await result).toBe(1);
      expect(c.err).toEqual([`Deployment sample is still ${status} after ${seconds ?? "600"} s. Check it with: omega deploy status --control-plane ${quoted(BASE)} --token-file ${quoted(f.tokenFile)} --name 'sample'`]);
    });
  }
  for (const json of [false, true]) {
    it.each(["failed", "deleting", "completed"])(`remote teardown %s retains structured JSON=${json} and exact human stream`, async (status) => {
      const f = await fixture(), c = capture();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => new Response(JSON.stringify(init?.method === "GET" ? { deployments: [{ id: "dep-1", name: "sample" }] } : {
        deployment: { id: "dep-1", name: "sample" }, operation: { id: "op-1", kind: "delete", status, idempotencyKey: new Headers(init?.headers).get("idempotency-key") },
        ...(status === "completed" ? { deleted: { id: "dep-1", name: "sample", containers: 1, images: 1, volume: true } } : {})
      })));
      expect(await deployCommand(["teardown", ...f.flags, "--yes", ...(json ? ["--json"] : [])], c.io)).toBe(status === "failed" ? 1 : 0);
      const check = `omega deploy status --control-plane ${quoted(BASE)} --token-file ${quoted(f.tokenFile)} --name 'sample'`;
      if (json) { expect(JSON.parse(c.out[0]!)).toMatchObject({ operation: { status } }); expect(c.err).toEqual([]); }
      else if (status === "failed") { expect(c.out).toEqual([]); expect(c.err).toEqual([`Teardown failed for sample. Check its status with: ${check}`]); }
      else expect(c.out).toEqual(status === "completed" ? ["Removed sample."] : ["Teardown accepted for sample; deletion is in progress. 'No deployment named sample.' means the control plane no longer lists that name in this workspace.", check]);
    });
  }
});

describe("F11 local presentation", () => {
  for (const explicitName of [false, true]) {
    it.each(["workflow", "agent", "removed", "renamed", "manifest-file", "removed-manifest-file"])(`status finds the project's recorded deployment with %s (explicit name=${explicitName})`, async (shape) => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-status-root-")));
      roots.push(root);
      const project = path.join(root, "init-project"), manifest = path.join(project, "omega.studio.json");
      await mkdir(project);
      if (shape === "workflow" || shape === "agent") await writeFile(path.join(project, `omega.${shape}.json`), "{}");
      else {
        await writeFile(manifest, JSON.stringify({ name: shape === "manifest-file" ? "Manifest Project" : "init-project", entries: [] }));
        if (shape === "renamed") await rename(manifest, `${manifest}.editing`);
        else if (shape !== "manifest-file") await rm(manifest);
      }
      const name = explicitName ? "chosen-name" : shape === "manifest-file" ? "manifest-project" : "init-project";
      const record: NonNullable<Awaited<ReturnType<typeof server.localDockerStatus>>>["record"] = {
        schema: "omega-local-deployment/1", name, prefix: server.DEFAULT_RESOURCE_PREFIX, port: 3000,
        volume: "fixture-data", studio: false, current: 1,
        revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", bundleSha256: "fixture", contentSha256: "fixture", createdAt: "2026-10-31T00:00:00Z", status: "live" }]
      };
      const directory = path.join(project, ".omega/deploy/local", name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "deployment.json"), JSON.stringify(record));
      const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
      const docker = vi.fn(async () => ({ code: 0, stdout: "running\n", stderr: "" }));
      vi.mocked(server.localDockerStatus).mockImplementation((options) => actual.localDockerStatus({ ...options, docker }));
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ status: "ok" })));
      const c = capture(), projectInput = shape.endsWith("manifest-file") ? manifest : project;
      expect(await deployCommand(["status", "--local-docker", "--project", projectInput, ...(explicitName ? ["--name", name] : [])], c.io)).toBe(0);
      expect(server.localDockerStatus).toHaveBeenCalledWith({ projectRoot: project, name });
      expect(docker).toHaveBeenCalledWith(["container", "inspect", "--format", "{{.State.Status}}", "fixture-r1"]);
      expect(c.err).toEqual([]);
      expect(c.out[0]).toBe(`${name}: revision 1 running, health 200 ok`);
    });
  }
  it("C-07.a names the supplied init directory, not its parent", async () => {
    const project = await realpath(await mkdtemp(path.join(tmpdir(), "omega-status-missing-")));
    roots.push(project);
    await writeFile(path.join(project, "omega.workflow.json"), "{}");
    vi.mocked(server.localDockerStatus).mockResolvedValue(undefined);
    const c = capture(), name = server.deploymentNameFrom(path.basename(project));
    expect(await deployCommand(["status", "--local-docker", "--project", project], c.io)).toBe(1);
    expect(server.localDockerStatus).toHaveBeenCalledWith({ projectRoot: project, name });
    expect(c.err).toEqual([`No local Docker deployment named ${name} in ${project}. Deploy it with omega deploy --local-docker, or check --project and --name.`]);
  });
  it("status bypasses project validation and explains not-found", async () => {
    const f = await fixture(), c = capture();
    await writeFile(path.join(f.project, "omega.studio.json"), "broken project");
    vi.mocked(server.localDockerStatus).mockResolvedValue(undefined);
    expect(await deployCommand(["status", "--local-docker", "--project", f.project, "--name", "sample"], c.io)).toBe(1);
    expect(server.localDockerStatus).toHaveBeenCalledWith({ projectRoot: f.project, name: "sample" });
    expect(c.err).toEqual([`No local Docker deployment named sample in ${f.project}. Deploy it with omega deploy --local-docker, or check --project and --name.`]);
  });
  it.each([null, 2])("explains current revision %s instead of none/healthy-looking output", async (current) => {
    const f = await fixture(), c = capture();
    vi.mocked(server.localDockerStatus).mockResolvedValue({ record: { current, revisions: [] }, state: current === null ? "none" : "running", health: null, url: "http://127.0.0.1:3000" } as unknown as NonNullable<Awaited<ReturnType<typeof server.localDockerStatus>>>);
    expect(await deployCommand(["status", "--local-docker", "--project", f.project, "--name", "sample"], c.io)).toBe(1);
    expect(c.out).toEqual(current === null ? ["sample has no current local revision recorded. Deploy it again with omega deploy --local-docker.", "  Runtime    unknown", "  Revisions  none live"] : ["sample: revision 2 running, but its /health response could not be read. Check the deployment's logs.", "  URL        http://127.0.0.1:3000", "  Runtime    unknown", "  Revisions  r2 live"]);
  });
  it("a deployment whose first revision never started says so, with the next step, not that its record may be behind", async () => {
    const f = await fixture(), c = capture();
    vi.mocked(server.localDockerStatus).mockResolvedValue({ record: { current: null, admission: { generation: 1 }, revisions: [{ revision: 1, status: "failed" }] }, state: "none", health: null, url: "http://127.0.0.1:3000" } as unknown as NonNullable<Awaited<ReturnType<typeof server.localDockerStatus>>>);
    expect(await deployCommand(["status", "--local-docker", "--project", f.project, "--name", "sample"], c.io)).toBe(1);
    expect(c.out[0]).toBe("sample has no live revision: revision 1 did not start, and nothing is running. Fix the cause its deploy printed, then deploy again with omega deploy --local-docker, or remove it with omega deploy teardown --local-docker --name sample.");
  });
  it.each([false, true])("local deploy token row is absolute/aligned and progress is indented (json=%s)", async (json) => {
    const f = await fixture(), c = capture();
    const tokenFile = path.join(f.project, ".omega/deploy/local/sample/token");
    const value = { name: "sample", revision: 1, previousRevision: null, url: "http://127.0.0.1:3000", tokenFile, studioUrl: null, container: "c", image: "i", volume: "v", entries: [], bundle: { files: 1, sha256: "0123456789abcdef", excluded: [] } } as unknown as server.LocalDeployment;
    vi.mocked(server.deployLocalDocker).mockImplementation(async (options) => { options.log?.("#1 [1/2] FROM node:22"); return value; });
    expect(await deployCommand(["--local-docker", "--project", f.project, "--name", "sample", ...(json ? ["--json"] : [])], c.io)).toBe(0);
    if (json) { expect(c.out).toHaveLength(1); expect(JSON.parse(c.out[0]!)).toEqual(value); }
    else { expect(c.out).toContain(`  Token file      ${tokenFile} (send its contents as Authorization: Bearer)`); expect(c.out).toContain("  #1 [1/2] FROM node:22"); }
  });
  it("local teardown JSON names what was removed and requests no human-only observations", async () => {
    const f = await fixture(), c = capture();
    await localRecord(f.project);
    await realTeardown(f.project);
    // One shape: the fields teardown always reported, then the networks, the token file and the untagged images it removed.
    const report = { containers: ["fixture-r1"], images: [], volumes: [], keptData: true, networks: [], tokenFile: null, untaggedImages: [] };
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample", "--keep-data", "--json"], c.io)).toBe(0);
    expect(c.out).toEqual([JSON.stringify(report, null, 2)]);
    expect(server.teardownLocalDocker).toHaveBeenCalledWith({ projectRoot: f.project, name: "sample", prefix: server.DEFAULT_RESOURCE_PREFIX, keepData: true, manageKeptSecrets: true });
  });
  for (const shape of ["init", "studio-directory", "studio-file"]) {
    for (const explicitName of [false, true]) {
      it.each([false, true])(`teardown confines records and labelled resources to the deploy-time target (${shape}, explicit name=${explicitName}, keep=%s)`, async (keepData) => {
        const f = await fixture();
        if (shape === "init") {
          await rm(path.join(f.project, "omega.studio.json"));
          await writeFile(path.join(f.project, "omega.capabilities.json"), "{}");
          await writeFile(path.join(f.project, "omega.agent.json"), JSON.stringify({ id: "a", name: "A", model: "echo", instructions: "Hi." }));
        }
        const projectInput = shape === "studio-file" ? path.join(f.project, "omega.studio.json") : f.project;
        const name = explicitName ? "chosen-name" : server.deploymentNameFrom(server.checkDeployProject(projectInput).name);
        const flags = ["--local-docker", "--project", projectInput, ...(explicitName ? ["--name", name] : [])];
        // Exercise deploy's real root/name selection, writing the record where its deployer was asked to.
        vi.mocked(server.deployLocalDocker).mockImplementation(async (options) => {
          const files = await localRecord(options.projectPath, options.name);
          return { name: options.name, revision: 1, previousRevision: null, url: "http://127.0.0.1:3000", tokenFile: files.tokenFile,
            studioUrl: null, container: "fixture-r1", image: "fixture:r1", volume: "fixture-data", entries: [],
            bundle: { files: 1, sha256: "0123456789abcdef", excluded: [] } } as unknown as server.LocalDeployment;
        });
        expect(await deployCommand([...flags, "--json"], capture().io)).toBe(0);
        expect(server.deployLocalDocker).toHaveBeenCalledWith(expect.objectContaining({ projectPath: f.project, name }));
        const directory = path.join(f.project, ".omega/deploy/local", name), tokenFile = path.join(directory, "token");
        const digest = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
        const tokenDigest = await digest(tokenFile);
        expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
        const decoys = [await localRecord(f.root, name), await localRecord(f.project, "other")];
        const decoyFiles = decoys.flatMap((files) => [files.recordFile, files.tokenFile]);
        const decoyDigests = await Promise.all(decoyFiles.map(digest));
        vi.mocked(server.localDockerStatus).mockResolvedValue(undefined);
        expect(await deployCommand(["status", ...flags], capture().io)).toBe(1);
        expect(server.localDockerStatus).toHaveBeenCalledWith({ projectRoot: f.project, name });
        const filters = ["--filter", `label=org.omega.deploy.prefix=${server.DEFAULT_RESOURCE_PREFIX}`, "--filter", `label=org.omega.deploy.name=${name}`];
        const containers = new Set(["fixture-r1", "unrelated-r1"]), images = new Set(["fixture:r1", "unrelated:r1"]), volumes = new Set(["fixture-data", "unrelated-data"]);
        const docker = vi.fn(async (args: readonly string[]) => {
          const selected = filters.every((value) => args.includes(value));
          let stdout = "";
          // The fixture resources were deployed from this project, so they carry its owner label.
          if (args[1] === "inspect") stdout = ownedInspection(args, f.project, name) ?? "";
          else if (args[1] === "ls" && selected) {
            if (args[0] === "container" && containers.has("fixture-r1")) stdout = "fixture-r1\n";
            if (args[0] === "image" && images.has("fixture:r1")) stdout = args.includes("{{.ID}}") ? `${IMAGE_ID}\n` : "fixture:r1\n";
            if (args[0] === "volume" && volumes.has("fixture-data")) stdout = "fixture-data\n";
          } else if (args[0] === "rm") args.slice(2).forEach((id) => containers.delete(id === CONTAINER_ID ? "fixture-r1" : id));
          else if (args[0] === "image" && args[1] === "rm") args.slice(2).forEach((id) => images.delete(id === IMAGE_ID ? "fixture:r1" : id));
          else if (args[0] === "volume" && args[1] === "rm") args.slice(3).forEach((id) => volumes.delete(id));
          return { code: 0, stdout, stderr: "" };
        });
        const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
        vi.mocked(server.teardownLocalDocker).mockImplementation((options) => actual.teardownLocalDocker({ ...options, docker }));
        const c = capture();
        expect(await deployCommand(["teardown", ...flags, "--yes", ...(keepData ? ["--keep-data"] : [])], c.io)).toBe(0);
        // Without --name, the old parent fallback matches no labelled resource.
        if (!explicitName) expect(docker).toHaveBeenCalledWith(["rm", "--force", CONTAINER_ID], undefined);
        expect(existsSync(directory)).toBe(keepData);
        expect(existsSync(path.join(directory, "deployment.json"))).toBe(keepData);
        expect(existsSync(tokenFile)).toBe(keepData);
        expect(server.teardownLocalDocker).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: f.project, name, keepData }));
        expect(docker).toHaveBeenCalledWith(["container", "ls", "--all", ...filters, "--format", "{{.Names}}"], undefined);
        // Removals use verified IDs, never names or tags that could be reused.
        expect(docker).toHaveBeenCalledWith(["rm", "--force", CONTAINER_ID], undefined);
        if (!keepData) expect(docker).toHaveBeenCalledWith(["image", "rm", "--force", "--no-prune", IMAGE_ID]);
        expect([...containers]).toEqual(["unrelated-r1"]);
        expect([...images]).toEqual(keepData ? ["fixture:r1", "unrelated:r1"] : ["unrelated:r1"]);
        expect([...volumes]).toEqual(keepData ? ["fixture-data", "unrelated-data"] : ["unrelated-data"]);
        if (keepData) {
          expect(docker).not.toHaveBeenCalledWith(["volume", "rm", "--force", "fixture-data"], undefined);
          expect(await digest(tokenFile)).toBe(tokenDigest);
          expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
          expect(JSON.parse(await readFile(path.join(directory, "deployment.json"), "utf8"))).toMatchObject({ name, current: null });
        } else expect(docker).toHaveBeenCalledWith(["volume", "rm", "--force", "fixture-data"], undefined);
        expect(decoyFiles.every((file) => existsSync(file))).toBe(true);
        expect(await Promise.all(decoyFiles.map(digest))).toEqual(decoyDigests);
        expect(c.err).toEqual([]);
        expect(c.out).toEqual(keepData ? [`Removed ${name}'s containers. Its images, stored runs and access token were kept.`,
          "  containers: 1 removed (fixture-r1)", "  images: kept (--keep-data)", "  run store: kept (--keep-data)", "  network: none found", "  token file: kept (--keep-data)"]
          : [`Removed ${name}, including its stored runs and access token.`,
            "  containers: 1 removed (fixture-r1)", "  images: 1 tag removed (fixture:r1)", "  run store: volume fixture-data removed", "  network: none found", `  token file: ${tokenFile} removed`]);
      });
    }
  }
  it("init-only teardown from cwd with --name removes the child's record and token", async () => {
    const f = await fixture(), c = capture();
    await rm(path.join(f.project, "omega.studio.json"));
    await writeFile(path.join(f.project, "omega.capabilities.json"), "{}");
    const files = await localRecord(f.project), docker = await realTeardown(f.project);
    vi.spyOn(process, "cwd").mockReturnValue(f.project);
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--name", "sample"], c.io)).toBe(0);
    expect(existsSync(files.recordFile)).toBe(false);
    expect(existsSync(files.tokenFile)).toBe(false);
    expect(existsSync(path.dirname(files.recordFile))).toBe(false);
    expect(server.teardownLocalDocker).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: f.project, name: "sample" }));
    expect(docker).toHaveBeenCalledWith(["rm", "--force", CONTAINER_ID], undefined);
    expect(c.out).toEqual(["Removed sample, including its stored runs and access token.",
      "  containers: 1 removed (fixture-r1)", "  images: none found", "  run store: volume fixture-data removed", "  network: none found", `  token file: ${files.tokenFile} removed`]);
    expect(c.err).toEqual([]);
  });
  it.each([false, true])("init-only empty teardown prints C-01.nothingFound for the project (keep=%s)", async (keepData) => {
    const f = await fixture(), c = capture();
    await rm(path.join(f.project, "omega.studio.json"));
    await realTeardown();
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample", ...(keepData ? ["--keep-data"] : [])], c.io)).toBe(0);
    expect(server.teardownLocalDocker).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: f.project }));
    expect(c.out).toEqual([`No local Docker deployment named sample in ${f.project}. Nothing was removed.`]);
  });
  it.each([false, true])("init-only teardown leaves a parent-only record and token untouched (keep=%s)", async (keepData) => {
    const f = await fixture(), c = capture();
    await rm(path.join(f.project, "omega.studio.json"));
    const files = await localRecord(f.root);
    const before = await readFile(files.recordFile, "utf8");
    // The labelled resources are this project's (its record was lost); the parent's record still names them.
    await realTeardown(f.project);
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample", ...(keepData ? ["--keep-data"] : [])], c.io)).toBe(0);
    expect(existsSync(files.recordFile)).toBe(true);
    expect(existsSync(files.tokenFile)).toBe(true);
    expect(await readFile(files.recordFile, "utf8")).toBe(before);
    expect(c.out).toEqual([`Removed sample: 1 container(s), 0 image(s), ${keepData ? 0 : 1} volume(s)${keepData ? " (run store volume and token kept)" : ""}`]);
  });
  it.each([false, true])("--name for a deployment recorded in another project uses legacy counts (keep=%s)", async (keepData) => {
    const f = await fixture(), c = capture();
    const files = await localRecord(path.join(f.root, "other-project"));
    // The labelled resources are this project's; another project's resources are refused (local-docker-ownership.test.ts).
    await realTeardown(f.project);
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample", ...(keepData ? ["--keep-data"] : [])], c.io)).toBe(0);
    expect(server.teardownLocalDocker).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: f.project }));
    expect(existsSync(files.recordFile)).toBe(true);
    expect(existsSync(files.tokenFile)).toBe(true);
    expect(c.out).toEqual([`Removed sample: 1 container(s), 0 image(s), ${keepData ? 0 : 1} volume(s)${keepData ? " (run store volume and token kept)" : ""}`]);
  });
  for (const manifestFile of [false, true]) {
    it.each([false, true])(`normal project prints byte-exact C-01 with real record/token (manifest file=${manifestFile}, keep=%s)`, async (keepData) => {
      const f = await fixture(), c = capture(), files = await localRecord(f.project);
      await realTeardown(f.project);
      const projectInput = manifestFile ? path.join(f.project, "omega.studio.json") : f.project;
      expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", projectInput, "--name", "sample", ...(keepData ? ["--keep-data"] : [])], c.io)).toBe(0);
      expect(existsSync(files.recordFile)).toBe(keepData);
      expect(existsSync(files.tokenFile)).toBe(keepData);
      expect(c.out).toEqual(keepData ? ["Removed sample's containers. Its images, stored runs and access token were kept.",
        "  containers: 1 removed (fixture-r1)", "  images: kept (--keep-data)", "  run store: kept (--keep-data)", "  network: none found", "  token file: kept (--keep-data)"]
        : ["Removed sample, including its stored runs and access token.",
          "  containers: 1 removed (fixture-r1)", "  images: none found", "  run store: volume fixture-data removed", "  network: none found", `  token file: ${files.tokenFile} removed`]);
    });
    it.each([false, true])(`normal empty project prints byte-exact C-01.nothingFound (manifest file=${manifestFile}, keep=%s)`, async (keepData) => {
      const f = await fixture(), c = capture();
      await realTeardown();
      const projectInput = manifestFile ? path.join(f.project, "omega.studio.json") : f.project;
      expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", projectInput, "--name", "sample", ...(keepData ? ["--keep-data"] : [])], c.io)).toBe(0);
      expect(c.out).toEqual([`No local Docker deployment named sample in ${f.project}. Nothing was removed.`]);
    });
  }
  it("does not claim removal when a pre-existing token survives a successful teardown report", async () => {
    const f = await fixture(), c = capture(), files = await localRecord(f.project);
    vi.mocked(server.teardownLocalDocker).mockImplementation(async (options) => {
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
      return { containers: ["fixture-r1"], images: [], volumes: [], keptData: false, networks: [], tokenFile: null, untaggedImages: [] };
    });
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample"], c.io)).toBe(0);
    expect(existsSync(files.tokenFile)).toBe(true);
    expect(c.out).toEqual(["Removed sample: 1 container(s), 0 image(s), 0 volume(s)"]);
  });
  it("TEARDOWN-LISTS-REMOVED names at most five containers, the run store's volume apart from the others, every network, and no token file the report does not name", async () => {
    const f = await fixture(), c = capture(), files = await localRecord(f.project);
    vi.mocked(server.teardownLocalDocker).mockImplementation(async (options) => {
      await rm(path.dirname(files.recordFile), { recursive: true });
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
      return { containers: ["s-r1", "s-r2", "s-r3", "s-r4", "s-r5", "s-r6", "s-front"], images: ["s:r5", "s:r6"], volumes: ["fixture-data", "s-pg", "s-front-state"], keptData: false,
        networks: ["s-net", "s-front-net"], tokenFile: null, untaggedImages: [`sha256:${"0123456789ab".repeat(5)}abcd`] };
    });
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample"], c.io)).toBe(0);
    expect(c.out).toEqual(["Removed sample, including its stored runs and access token.",
      "  containers: 7 removed (s-r1, s-r2, s-r3, s-r4, s-r5 and 2 more)", "  images: 2 tags removed (s:r5, s:r6); 1 untagged removed (0123456789ab)", "  run store: volume fixture-data removed",
      "  other volumes: s-pg, s-front-state removed", "  networks: s-net, s-front-net removed", "  token file: none found"]);
  });
  it("TEARDOWN-NAMES-IMAGES names every image tag with the number of tags, then the untagged images by short id with their number: no \"and N more\"", async () => {
    const f = await fixture(), c = capture(), files = await localRecord(f.project);
    vi.mocked(server.teardownLocalDocker).mockImplementation(async (options) => {
      await rm(path.dirname(files.recordFile), { recursive: true });
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
      return { containers: ["s-r4"], images: ["s:r3", "s:r4", "s-front:r1"], volumes: ["fixture-data"], keptData: false, networks: [], tokenFile: null,
        untaggedImages: ["a", "b", "c", "d"].map((digit) => `sha256:${digit.repeat(64)}`) };
    });
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample"], c.io)).toBe(0);
    expect(c.out[2]).toBe(`  images: 3 tags removed (s:r3, s:r4, s-front:r1); 4 untagged removed (${["a", "b", "c", "d"].map((digit) => digit.repeat(12)).join(", ")})`);
  });
  it("TEARDOWN-AFTER-KEEP-DATA removes what --keep-data kept without telling the user to pass --keep-data next time", async () => {
    const f = await fixture(), c = capture(), files = await localRecord(f.project);
    // What a --keep-data teardown leaves: the record with no current revision, every revision that served replaced, and the token.
    const kept = JSON.parse(await readFile(files.recordFile, "utf8"));
    await writeFile(files.recordFile, JSON.stringify({ ...kept, current: null, revisions: kept.revisions.map((item: object) => ({ ...item, status: "replaced" })) }));
    vi.mocked(server.teardownLocalDocker).mockImplementation(async (options) => {
      await rm(path.dirname(files.recordFile), { recursive: true });
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
      return { containers: [], images: ["fixture:r1"], volumes: ["fixture-data"], keptData: false, networks: [], tokenFile: files.tokenFile, untaggedImages: [] };
    });
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample"], c.io)).toBe(0);
    expect(c.out).toEqual(["Removed sample, including its stored runs and access token.",
      "  containers: none found", "  images: 1 tag removed (fixture:r1)", "  run store: volume fixture-data removed", "  network: none found", `  token file: ${files.tokenFile} removed`]);
    expect(c.out.join("\n")).not.toContain("--keep-data");
  });
  it.each([
    [false, true, false, false, false, ["Removed sample, including its stored runs and access token.",
      "  containers: none found", "  images: none found", "  run store: none found", "  network: none found", `  token file: ${REPORTED_TOKEN} removed`]],
    [true, true, true, false, false, ["Removed sample's containers. Its images, stored runs and access token were kept.",
      "  containers: none found", "  images: kept (--keep-data)", "  run store: kept (--keep-data)", "  network: none found", "  token file: kept (--keep-data)"]],
    [true, true, true, false, true, ["Removed sample's containers and images. Its stored runs and access token were kept.",
      "  containers: none found", "  images: 1 tag removed (fixture:r1)", "  run store: kept (--keep-data)", "  network: none found", "  token file: kept (--keep-data)"]],
    [false, false, false, true, false, "nothing"],
    [true, false, false, true, false, "nothing"],
    [true, true, false, false, false, "Removed sample: 0 container(s), 0 image(s), 0 volume(s) (run store volume and token kept)"],
    [true, true, false, false, true, "Removed sample: 0 container(s), 1 image(s), 0 volume(s) (run store volume and token kept)"]
  ] as const)("teardown copy follows observations and report (%s/%s/%s/%s/%s)", async (keepData, found, dataRetained, nothingFound, imageRemoved, expected) => {
    const f = await fixture(), c = capture();
    const files = found ? await localRecord(f.project) : undefined;
    vi.mocked(server.teardownLocalDocker).mockImplementation(async (options) => {
      if (!keepData && files !== undefined) await rm(path.dirname(files.recordFile), { recursive: true });
      options.onObserved?.({ found, dataRetained, nothingFound });
      return { containers: [], images: imageRemoved ? ["fixture:r1"] : [], volumes: [], keptData: keepData,
        networks: [], tokenFile: !keepData && found ? REPORTED_TOKEN : null, untaggedImages: [] };
    });
    expect(await deployCommand(["teardown", "--local-docker", "--yes", "--project", f.project, "--name", "sample", ...(keepData ? ["--keep-data"] : [])], c.io)).toBe(0);
    expect(c.out).toEqual(expected === "nothing" ? [`No local Docker deployment named sample in ${f.project}. Nothing was removed.`] : typeof expected === "string" ? [expected] : expected);
  });
});
