// A project with omega.studio.json's `bridge` key, deployed with --local-docker (ANY-HARNESS-r2 P1, C8 by place:
// locally). The project check takes a bridge-only project and refuses a bridge the bundle cannot carry; the deploy needs a
// runtime at contract 5; and once /health is 200, every entry of the new revision must have loaded: an agent that did not
// load (its import failed) fails the revision, which is removed while the previous one serves again, and the output
// names the agent and its error in one line. Scripted Docker and HTTP only, as local-docker-redeploy-port.test.ts.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { BRIDGE_RUNTIME_CONTRACT, DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { withBridgeRuntime } from "./image-build.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "./local-record.js";
import { chooseRuntime } from "./local-runtime.js";
import { checkDeployProject, DeployProjectError } from "./project-check.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const NAME = "bridged";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18090;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;

const READY = [{ id: "triage", kind: "bridge", status: "ready", loadError: null }];
const BROKEN = [
  { id: "triage", kind: "bridge", status: "ready", loadError: null },
  { id: "billing", kind: "bridge", status: "error", loadError: { code: "missing_dependency", message: "ModuleNotFoundError: No module named 'missing_pkg'\nTraceback (most recent call last)", hint: null } }
];

function labelsFrom(args: readonly string[]): Labels {
  const labels: Labels = {};
  args.forEach((arg, index) => {
    if (arg !== "--label") return;
    const text = args[index + 1]!;
    const at = text.indexOf("=");
    labels[text.slice(0, at)] = text.slice(at + 1);
  });
  return labels;
}

/** The stateful scripted Docker of local-docker-redeploy-port.test.ts, with each revision's /studio/v1/entries. */
function fakeDocker() {
  const calls: string[][] = [];
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string }>();
  const volumes = new Map<string, { labels: Labels; createdAt?: string }>();
  const images = new Set<string>();
  const imageIds = new Map<string, string>();
  const entriesByRevision = new Map<number, unknown[]>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) {
        return result(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT }, Env: ["NODE_VERSION=22.23.3"] } }]));
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: "No such image" };
      return result(JSON.stringify({ id: imageId(tag), labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME }, tags: [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map((image) => format === "{{.Tag}}" ? image.split(":")[1]! : format === "{{.ID}}" ? imageId(image) : image).join("\n"));
    }
    if (args[0] === "build") { images.add(args[args.indexOf("--tag") + 1]!); return OK; }
    if (args[0] === "container" && args[1] === "ls") {
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const name = args.at(-1)!;
      const item = args[0] === "container" ? containers.get(name) ?? [...containers.values()].find((value) => value.id === name) : volumes.get(name);
      if (item === undefined) return { code: 1, stdout: "", stderr: `No such ${args[0]}: ${name}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        return result(JSON.stringify({ id: item.id, labels: item.labels }));
      }
      if (format.includes(".CreatedAt") && !("running" in item)) {
        item.createdAt ??= `created-${++identity}`;
        return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = containers.get(name)?.running === true;
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args) });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    if (args[0] === "run" && args.includes("--detach")) {
      containers.set(args[args.indexOf("--name") + 1]!, { labels: labelsFrom(args), running: true, port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1]) });
      return result("container-id");
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = containers.get(args.at(-1)!);
      if (item !== undefined) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name);
      return OK;
    }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) for (const tag of images) if (tag === ref || imageId(tag) === ref) images.delete(tag);
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "logs") return { ...OK, stdout: "Traceback (most recent call last):\nModuleNotFoundError: No module named 'missing_pkg'\n" };
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return {
    docker: loopbackGateFake(docker), calls,
    serve(revision: number, entries: unknown[]) { entriesByRevision.set(revision, entries); },
    fetch(url: string) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined) return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      const revision = Number(live.labels[LABELS.revision]);
      return new Response(JSON.stringify(url.endsWith("/health")
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision } }
        : { entries: entriesByRevision.get(revision) ?? [] }), { status: 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;
async function bridgedProject(bridge: Record<string, unknown> = { command: ["python3", "-I", "server.py"], env: ["ANTHROPIC_API_KEY"] }): Promise<string> {
  const dir = path.join(temporary, "project");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ name: NAME, entries: [], bridge }));
  await writeFile(path.join(dir, "server.py"), "print('serving')\n");
  return dir;
}

beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-bridge-"));
  root = await bridgedProject();
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    if (response.status !== 200 || (options.revision !== undefined && body.deployment?.revision !== options.revision)) throw new Error("scripted revision is not healthy");
    return body;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = () => deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT });

describe("checking a project with a bridge", () => {
  it("takes a bridge-only project and says it has a bridge", () => {
    const project = checkDeployProject(root);
    expect(project).toMatchObject({ name: NAME, source: "manifest", entries: [], bridge: true });
  });

  it("refuses a bridge whose directory or program the bundle cannot carry, and an Omega variable by name", async () => {
    root = await bridgedProject({ command: ["python3"], cwd: "../" });
    expect(() => checkDeployProject(root)).toThrow("bridge.cwd is outside the project");
    root = await bridgedProject({ command: ["./bin/agent"] });
    expect(() => checkDeployProject(root)).toThrow("bridge.command runs ./bin/agent, which does not exist");
    root = await bridgedProject({ command: ["python3"], env: ["OMEGA_SERVE_TOKEN"] });
    expect(() => checkDeployProject(root)).toThrow(DeployProjectError);
    expect(() => checkDeployProject(root)).toThrow("never given to an agent process");
  });
});

describe("the runtime a bridge project needs", () => {
  it("is contract 5 for a project with a bridge, and unchanged for one without", () => {
    expect(BRIDGE_RUNTIME_CONTRACT).toBe("5");
    expect(withBridgeRuntime(chooseRuntime({}), { bridge: true })).toMatchObject({ image: DEFAULT_RUNTIME_IMAGE, ownTag: true, contract: "5" });
    expect(withBridgeRuntime(chooseRuntime({ runtimeImage: "acme/runtime:1" }), { bridge: true })).toMatchObject({ ownTag: false, contract: "5" });
    expect(withBridgeRuntime(chooseRuntime({}), {})).toMatchObject({ contract: "4" });
  });
});

describe("a local deploy of a bridge project", () => {
  it("is live when every entry loaded", async () => {
    fake.serve(1, READY);
    const deployed = await deploy();
    expect(deployed).toMatchObject({ revision: 1, entries: [{ id: "triage", status: "ready", error: null }] });
  });

  it("fails a revision whose agent did not load: it is removed, the previous one serves again, and the output names the agent and its error", async () => {
    fake.serve(1, READY);
    await deploy();
    fake.serve(2, BROKEN);
    const failing = deploy();
    await expect(failing).rejects.toThrow(
      `Revision 2 of ${NAME} did not start: agent billing did not load (missing_dependency): ModuleNotFoundError: No module named 'missing_pkg'. ` +
      "Revision 2 was removed. Revision 1 is serving again.");
    const message = await failing.catch((error: Error) => error.message);
    expect(message.split("\n")).toHaveLength(1);
    expect(fake.calls).toContainEqual(["rm", "--force", NAMES.container(2)]);
    expect(fake.calls).toContainEqual(["start", NAMES.container(1)]);
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(record.revisions.map(({ revision, status }) => ({ revision, status }))).toEqual([{ revision: 1, status: "live" }, { revision: 2, status: "failed" }]);
  });

  it("bounds an agent's error to one line of at most 300 characters", async () => {
    fake.serve(1, [{ id: "noisy", kind: "bridge", status: "error", loadError: { code: "module_failed", message: `ImportError: ${"z".repeat(1000)}`, hint: null } }]);
    const message = await deploy().catch((error: Error) => error.message);
    const shown = /agent noisy did not load \(module_failed\): (.*)\. Revision 1 was removed\./.exec(message)?.[1] ?? "";
    expect(shown.length).toBe(300);
    expect(shown.endsWith("…")).toBe(true);
  });
});

describe("P7 describe display and recovery hints", () => {
  it("preserves only the four described display fields", async () => {
    const display = { framework: "openai-agents", state: "native", requiredEnv: ["OPENAI_API_KEY"], optionalEnv: ["MODEL_ENDPOINT"] };
    fake.serve(1, [{ ...READY[0], ...display, adapter: "must-not-project", module: "private.py", export: "private", credentials: { value: "synthetic-not-for-display" } }]);
    expect((await deploy()).entries).toEqual([{ id: "triage", status: "ready", error: null, ...display }]);
  });

  it("preserves explicit null and empty arrays without filling absent fields", async () => {
    fake.serve(1, [{ ...READY[0], framework: null, requiredEnv: [], optionalEnv: [] }]);
    expect((await deploy()).entries).toEqual([{ id: "triage", status: "ready", error: null, framework: null, requiredEnv: [], optionalEnv: [] }]);
  });

  it("leaves legacy entries without invented display metadata", async () => {
    fake.serve(1, READY);
    expect((await deploy()).entries).toEqual([{ id: "triage", status: "ready", error: null }]);
  });

  it("does not invent display metadata from inherited fields", async () => {
    fake.serve(1, READY);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const response = fake.fetch(url);
      if (!url.endsWith("/studio/v1/entries")) return response;
      const body = await response.json();
      for (const entry of body.entries) Object.setPrototypeOf(entry, { framework: "phantom", state: "save", requiredEnv: ["PHANTOM_KEY"], optionalEnv: [] });
      response.json = async () => body;
      return response;
    }));
    expect((await deploy()).entries).toEqual([{ id: "triage", status: "ready", error: null }]);
  });

  it("does not project malformed display fields or environment values", async () => {
    fake.serve(1, [{ ...READY[0], framework: { value: "not-a-framework" }, state: "invented", requiredEnv: ["KEY=synthetic-value"], optionalEnv: [17] }]);
    expect((await deploy()).entries).toEqual([{ id: "triage", status: "ready", error: null }]);
  });

  it("retains the described next step while preserving rollback", async () => {
    fake.serve(1, READY);
    await deploy();
    fake.serve(2, [{ id: "triage", kind: "bridge", status: "error", loadError: {
      code: "env_unreadable", message: "Missing required variables: MODEL_API_KEY",
      hint: "Add --secret MODEL_API_KEY and list MODEL_API_KEY in bridge.env."
    } }]);
    const failing = deploy();
    await expect(failing).rejects.toThrow("Next step: Add --secret MODEL_API_KEY and list MODEL_API_KEY in bridge.env.");
    await expect(failing).rejects.toThrow("Revision 2 was removed. Revision 1 is serving again.");
    expect(readLocalRecord(root, NAME)?.current).toBe(1);
    expect(fake.calls).toContainEqual(["start", NAMES.container(1)]);
  });

  it("bounds the next step to one control-free line", async () => {
    fake.serve(1, [{ id: "triage", kind: "bridge", status: "error", loadError: {
      code: "module_failed", message: "Import failed", hint: `Use /tmp\u001b\u009b ${"x".repeat(400)}\nsecond-line-must-not-print`
    } }]);
    const failing = deploy();
    await expect(failing).rejects.toThrow("Next step: Use /tmp");
    const message = await failing.catch((error: Error) => error.message);
    const shown = /Next step: (.*?)\. Revision 1 was removed\./u.exec(message)?.[1] ?? "";
    expect(shown).toHaveLength(300);
    expect(shown.endsWith("…")).toBe(true);
    expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(message).not.toContain("second-line-must-not-print");
  });

  it.each(["\u009b", "."])("does not emit an empty next-step label for %j", async (hint) => {
    fake.serve(1, [{ id: "triage", kind: "bridge", status: "error", loadError: { code: "module_failed", message: "Import failed", hint } }]);
    const failing = deploy();
    await expect(failing).rejects.toThrow("Import failed. Revision 1 was removed.");
    const message = await failing.catch((error: Error) => error.message);
    expect(message).not.toContain("Next step:");
  });

  it.each([
    { id: "long-control-only", suffix: "" },
    { id: "control-prefixed-recovery", suffix: "Use /tmp." }
  ])("$id normalizes hints before truncation", async ({ suffix }) => {
    fake.serve(1, [{ id: "triage", kind: "bridge", status: "error", loadError: {
      code: "module_failed", message: "Import failed", hint: "\u009b".repeat(301) + suffix
    } }]);
    const failing = deploy();
    await expect(failing).rejects.toThrow("Revision 1 was removed.");
    const message = await failing.catch((error: Error) => error.message);
    if (suffix === "") expect(message).not.toContain("Next step:");
    else expect(message).toContain(`Next step: ${suffix}`);
    expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(message).not.toContain("…");
  });

  it.each([null, "", " \t\n"])("does not invent a next step from blank hint %j", async (hint) => {
    fake.serve(1, [{ id: "triage", kind: "bridge", status: "error", loadError: { code: "module_failed", message: "Import failed", hint } }]);
    const failing = deploy();
    await expect(failing).rejects.toThrow("Import failed. Revision 1 was removed.");
    const message = await failing.catch((error: Error) => error.message);
    expect(message).not.toContain("Next step:");
  });
});
