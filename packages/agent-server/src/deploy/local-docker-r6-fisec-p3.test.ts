// fi-security round 6, integrator 3 (p3). (BK2R6-4/BK2R6-2) One helper, escapeReleaseCommandForDisplay, shows a recorded release command
// on every line that names it: C0, DEL and C1 control characters as \uXXXX, the secret values masked, then cut to 60 characters, so a
// command a planted record carries cannot split, restyle or (through a C1 CSI) drive the terminal from a progress line. (BK2R6-3) The
// refusal of a damaged envSetSettings list names the deployment and revision as fields the CLI can build its suggestion from. (BK2CS-2)
// --reset-settings past a damaged list says what it dropped: the names when the list names them, else that every setting recorded as
// set with env set on that revision was dropped. Scripted Docker, the harness of local-docker-r6-review.test.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";

import { runReleaseCommand, type ReleasePlan } from "./local-docker-release.js";
import { changeLocalDockerEnv, deployLocalDocker, rollbackLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
// This file's scripted Docker does not model the owner labels the live ownership proof reads, so Docker's half of the proof stands in as
// held here; the MAC half (the revision's secretsMac over its names, settings and the release command the record held) is the real one.
// local-docker-release-proof.test.ts and local-docker-carry-proof.test.ts cover the Docker half with a Docker that models it.
vi.mock("./local-docker-proof.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./local-docker-proof.js")>();
  const { readLocalRecord: read, recordRelease } = await import("./local-record.js");
  const { revisionSecretsProven } = await import("./local-revision-mac.js");
  const { releaseCommandSha256 } = await import("./local-docker-buildlog.js");
  const revisionNamesProvenHere = async (options: { readonly projectRoot: string; readonly name: string; readonly revision: number }): Promise<boolean> => {
    const entry = read(options.projectRoot, options.name)?.revisions.find((item) => item.revision === options.revision);
    return entry !== undefined && revisionSecretsProven({ projectRoot: options.projectRoot, name: options.name, revision: entry });
  };
  const recordedReleaseProvenHere = async (options: { readonly projectRoot: string; readonly name: string }): Promise<boolean> => {
    const record = read(options.projectRoot, options.name), recorded = recordRelease(record);
    if (record === undefined || recorded === undefined || record.current === null) return false;
    const live = record.revisions.find((item) => item.revision === record.current) as { readonly releaseCommandSha256?: unknown } | undefined;
    return live?.releaseCommandSha256 === releaseCommandSha256(recorded.command) && await revisionNamesProvenHere({ ...options, revision: record.current });
  };
  return { ...actual, revisionNamesProvenHere, recordedReleaseProvenHere };
});
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18097;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;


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

/** Stateful version of the existing scripted Docker seam, including create-if-absent volumes. */
function fakeDocker(runtimeContract = RUNTIME_CONTRACT) {
  const calls: string[][] = [];
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string }>();
  const volumes = new Map<string, { labels: Labels; runs: string[]; createdAt?: string }>();
  const images = new Set<string>();
  // A built image's labels, read from the Dockerfile's LABEL instruction as Docker would.
  const imageLabels = new Map<string, Labels>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  let failedRevision: number | undefined;
  let failureMode: "health" | "run" = "health";
  let rollbackHealthy = true;
  let portRefusals = 0;
  let portRefusal = "";
  let refusedPort: number | undefined;
  const publishedPort = (args: readonly string[]) => args[0] === "start" ? containers.get(args.at(-1)!)?.port : Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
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
        return result(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: {
          [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: runtimeContract
        }, Env: ["NODE_VERSION=22.23.3"] } }]));
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      if (args.includes("{{json .Config.Labels}}")) return result(JSON.stringify(imageLabels.get(tag) ?? {}));
      return result(JSON.stringify({ id: imageId(tag), labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME },
        tags: tag.endsWith(":<none>") ? [] : [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
        : format === "{{.ID}}" ? imageId(image) : image).join("\n"));
    }
    if (args[0] === "build") {
      const tag = args[args.indexOf("--tag") + 1]!;
      images.add(tag);
      const line = readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8").split("\n").find((item) => item.startsWith("LABEL ")) ?? "";
      imageLabels.set(tag, Object.fromEntries([...line.matchAll(/([a-z0-9.-]+)=("(?:[^"\\]|\\.)*")/g)].map((match) => [match[1]!, JSON.parse(match[2]!) as string])));
      return OK;
    }
    if (args[0] === "container" && args[1] === "ls") {
      const publish = args.find((arg) => arg.startsWith("publish="));
      if (publish !== undefined) return result([...containers].filter(([, item]) => item.running && item.port === Number(publish.slice(8))).map(([name]) => name).join("\n"));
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
      if (format.includes(".CreatedAt") && "runs" in item) {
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
      // Docker never relabels an existing volume on `volume create`.
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), runs: [] });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    // Docker's own refusal while the host port is taken, for a run or the restart of a stopped revision.
    if (((args[0] === "run" && args.includes("--detach")) || args[0] === "start") && portRefusals > 0 && (refusedPort === undefined || publishedPort(args) === refusedPort)) {
      portRefusals -= 1;
      return { code: 125, stdout: "", stderr: portRefusal };
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const labels = labelsFrom(args);
      const revision = Number(labels[LABELS.revision]);
      if (revision === failedRevision && failureMode === "run") return { code: 1, stdout: "", stderr: "scripted docker run failure" };
      const id = String(++identity).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: revision !== failedRevision, id,
        port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1])
      });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = containers.get(args.at(-1)!);
      if (item !== undefined) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) {
        for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "volume" && args[1] === "rm") { for (const name of args.slice(2)) volumes.delete(name); return OK; }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) {
        for (const tag of images) if (tag === ref || imageId(tag) === ref) images.delete(tag);
      }
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "info") return result("8\t16777216000");
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return {
    docker: controlExecFake().wrap(docker), calls, containers, images, imageLabels,
    fail(revision: number, mode: "health" | "run" = "health") { failedRevision = revision; failureMode = mode; },
    unhealthyRollback() { rollbackHealthy = false; },
    refusePort(times: number, stderr: string, port?: number) { portRefusals = times; portRefusal = stderr; refusedPort = port; },
    fetch(url: string) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined || (!rollbackHealthy && Number(live.labels[LABELS.revision]) === 1)) {
        return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      }
      return new Response(JSON.stringify(url.endsWith("/health")
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

/** The release run on top of the scripted Docker: its exit code and output, whether the deployment network exists, and a hang until `docker kill`. */
function releaseDocker(base: ReturnType<typeof fakeDocker>) {
  const order: string[][] = [];
  const releases: Array<{ args: string[]; env: Readonly<Record<string, string>> | undefined }> = [];
  const script = { code: 0, lines: [] as string[], hang: false, network: false };
  let wake: (() => void) | undefined;
  const docker: DockerRunner = async (args, options) => {
    order.push([...args]);
    if (args[0] === "network" && args[1] === "inspect") return script.network ? { ...OK, stdout: "net" } : { code: 1, stdout: "", stderr: "Error: No such network" };
    if (args[0] === "kill") { wake?.(); return OK; }
    if (args[0] === "run" && args.includes("--name") && args[args.indexOf("--name") + 1]!.endsWith("-release")) {
      releases.push({ args: [...args], env: options?.env });
      for (const line of script.lines) options?.onLine?.(line);
      if (script.hang) { await new Promise<void>((resolve) => { wake = resolve; }); return { code: 137, stdout: "", stderr: "" }; }
      return { ...OK, code: script.code };
    }
    return base.docker(args, options);
  };
  return { docker, order, releases, script };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;
let docker: ReturnType<typeof releaseDocker>;
async function freshProject(): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker();
  docker = releaseDocker(fake);
}
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-r6-settings-"));
  root = path.join(temporary, "project");
  await freshProject();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    if (response.status !== 200 || (options.revision !== undefined && body.deployment?.revision !== options.revision)) {
      throw new Error("scripted revision is not healthy at requested endpoint");
    }
    return body;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});

const deploy = (extra: Record<string, unknown> = {}, log?: (line: string) => void) =>
  deployLocalDocker({ projectPath: root, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...(log === undefined ? {} : { log }), ...extra } as LocalDockerDeployOptions);
const changeEnv = (extra: Record<string, unknown>, log?: (line: string) => void) =>
  changeLocalDockerEnv({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...(log === undefined ? {} : { log }), ...extra } as never);
const scale = (extra: Record<string, unknown>) => scaleLocalDocker({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, ...extra } as never);
const rollback = (revision: number) => rollbackLocalDocker({ projectPath: root, name: NAME, docker: docker.docker, healthTimeoutMs: 1, port: PORT, revision } as never);
/** The settings `docker run` gave revision n's container (`--env NAME=value`; a bare `--env NAME` is a secret or the token). */
const containerEnv = (revision: number): Record<string, string> => {
  const run = fake.calls.find((args) => args[0] === "run" && args.includes("--detach") && args[args.indexOf("--name") + 1] === NAMES.container(revision))!;
  return Object.fromEntries(run.flatMap((arg, index) => run[index - 1] === "--env" && arg.includes("=") ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : []));
};
const revisionOf = (revision: number) => readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === revision)! as unknown as Record<string, unknown>;

const planOf = (extra: Partial<ReleasePlan>, lines: string[]): ReleasePlan => ({ command: "node migrate.js", timeoutS: 9, container: `${NAMES.container(1)}-release`, image: NAMES.image(1),
  network: NAMES.network, revision: 1, live: null, env: {}, secrets: {}, memory: undefined, cpus: undefined, log: (line: string) => lines.push(line), keep: { root, name: NAME }, ...extra });
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
// ESC (C0), CSI (C1) and NEL (C1): a C1 CSI drives a terminal as ESC [ does, and NEL breaks the line.
const COMMAND = "node m.js \u001b[31m \u009b2J \u0085 done";
const SHOWN = "node m.js \\u001b[31m \\u009b2J \\u0085 done";
const VALUE = "sentinel-planted-0001";

describe("BK2R6-4/BK2R6-2: escapeReleaseCommandForDisplay is the one way a recorded release command is shown", () => {
  it("is exported from the deploy module and the package, and escapes C0, DEL and C1 as \\uXXXX", async () => {
    const release = await import("./local-docker-release.js") as Record<string, unknown>;
    const index = await import("../index.js") as Record<string, unknown>;
    expect(typeof release.escapeReleaseCommandForDisplay).toBe("function");
    expect(index.escapeReleaseCommandForDisplay).toBe(release.escapeReleaseCommandForDisplay);
    const escape = release.escapeReleaseCommandForDisplay as (command: string, values?: readonly string[]) => string;
    expect(escape(COMMAND)).toBe(SHOWN);
    expect(escape("a\u0000b\u007fc\u0080d\u009fe")).toBe("a\\u0000b\\u007fc\\u0080d\\u009fe");
    expect(escape("plain command")).toBe("plain command");
  });

  it("masks the secret values before the 60-character cut, and never splits an escape", async () => {
    const release = await import("./local-docker-release.js") as Record<string, unknown>;
    const escape = release.escapeReleaseCommandForDisplay as (command: string, values?: readonly string[]) => string;
    expect(typeof escape).toBe("function");
    // 6 (the escape) + 50 + 1 = 57: a cut before the mask would leave the value's first three characters.
    const shown = escape(`\u001b${"x".repeat(50)} ${VALUE} tail`, [VALUE]);
    expect(shown).toBe(`\\u001b${"x".repeat(50)} [re…`);
    expect(shown).not.toContain(VALUE.slice(0, 3));
    // A value holding a control character is masked too.
    expect(escape(`run ${"tok\u001ben-value-1"}`, ["tok\u001ben-value-1"])).toBe("run [redacted]");
    // A cut never splits an escape: 59 characters, then an escape that would cross 60.
    expect(escape(`${"y".repeat(59)}\u001bz`)).toBe(`${"y".repeat(59)}…`);
  });

  it("the env set/unset progress line 'This re-runs the release command:' shows the escapes, no raw control character", async () => {
    const lines: string[] = [];
    await runReleaseCommand(docker.docker, planOf({ command: COMMAND, because: "environment", recordedAt: "2026-11-25T01:02:03.000Z" }, lines));
    const shown = lines.filter((line) => line.startsWith("This re-runs the release command:"));
    expect(shown).toEqual([`This re-runs the release command: ${SHOWN}`]);
  });

  for (const [label, extra] of [["Running the recorded", { recordedAt: "2026-11-25T01:02:03.000Z" }], ["Reusing the recorded", { recordedAt: "2026-11-25T01:02:03.000Z", limitOnly: true as const }]] as const) {
    it(`${label} release command line shows ESC, C1 CSI and NEL escaped`, async () => {
      const lines: string[] = [];
      await runReleaseCommand(docker.docker, planOf({ command: COMMAND, ...extra }, lines));
      const shown = lines.filter((line) => line.startsWith(label));
      expect(shown).toHaveLength(1);
      expect(shown[0]).toContain(`(${SHOWN}`);
      expect(CONTROL.test(shown[0]!)).toBe(false);
    });
  }

  it("the 'Cleared the recorded release command (was: ...)' line shows the escapes, no raw control character", async () => {
    await deploy({ env: { A: "1" }, releaseCommand: COMMAND });
    const lines: string[] = [];
    await deploy({ env: { A: "1" }, releaseCommand: null }, (line) => lines.push(line));
    const cleared = lines.filter((line) => line.startsWith("Cleared the recorded release command"));
    expect(cleared).toEqual([`Cleared the recorded release command (was: ${SHOWN}); none ran.`]);
  });

  it("the skipped line names a last run only by a safe revision number, and every progress line of an env set stays free of raw controls", async () => {
    await deploy({ env: { A: "1" }, releaseCommand: COMMAND });
    const lines: string[] = [];
    await changeEnv({ set: { B: "2" } }, (line) => lines.push(line));
    await changeEnv({ set: { C: "3" }, skipReleaseCommand: true }, (line) => lines.push(line));
    expect(lines.filter((line) => CONTROL.test(line))).toEqual([]);
    expect(lines).toContain(`This re-runs the release command: ${SHOWN}`);
    expect(lines.find((line) => line.startsWith("Release command: skipped"))).toMatch(/^Release command: skipped \(--skip-release-command; last run r2\)$/u);
  });
});

/** Revision n of the record, rewritten in place (the record is project data: a cloned repository may carry it damaged or planted). */
const editRevision = (n: number, change: (revision: Record<string, unknown>) => void) => {
  const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
  const record = JSON.parse(readFileSync(file, "utf8")) as { revisions: Record<string, unknown>[] };
  change(record.revisions.find((item) => item.revision === n)!);
  writeFileSync(file, JSON.stringify(record));
};

describe("BK2R6-3: a damaged env-set list is refused with its deployment and revision as fields", () => {
  it("a plain deploy, an env set and a scale throw LocalEnvSetSettingsMalformed naming the deployment and revision; the default text is unchanged", async () => {
    const { LocalEnvSetSettingsMalformed } = await import("./local-record.js") as unknown as { LocalEnvSetSettingsMalformed: new (...args: never[]) => Error };
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on" } });
    editRevision(2, (revision) => { revision.envSetSettings = ["FEATURE", "not a name"]; });
    for (const attempt of [() => deploy({ env: { A: "1" } }), () => changeEnv({ set: { B: "2" } }), () => scale({ memory: "512m" })]) {
      const error = await attempt().then(() => undefined, (caught: unknown) => caught as Error & { deployment?: string; revision?: number });
      expect(error).toBeInstanceOf(LocalEnvSetSettingsMalformed);
      expect([error!.deployment, error!.revision]).toEqual([NAME, 2]);
      expect(error!.message).toBe(`The settings set with env set recorded on revision 2 of ${NAME} are malformed; deploy with omega deploy --local-docker --name ${NAME} --reset-settings (it drops them; set them again with omega deploy env set).`);
    }
  });
});

describe("BK2CS-2: --reset-settings past a damaged env-set list says what it dropped, names only", () => {
  const settingLines = (lines: readonly string[]) => lines.filter((line) => /^(Keeping|Dropping) /u.test(line) || /--reset-settings/u.test(line));
  const damaged = async (list: unknown) => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on", LOG_LEVEL: "debug" } });
    editRevision(2, (revision) => { revision.envSetSettings = list; });
    await expect(deploy({ env: { A: "1" } })).rejects.toThrow(/--reset-settings/u);
    const lines: string[] = [];
    const result = await deploy({ env: { A: "1" }, resetSettings: true }, (line) => lines.push(line)) as unknown as Record<string, unknown>;
    return { lines: settingLines(lines), result, all: lines.join("\n") };
  };

  it("a list of names that is damaged (a duplicate, a name that is not a setting): the Dropping line names them, sorted, and says the list was damaged", async () => {
    const { lines, result, all } = await damaged(["LOG_LEVEL", "FEATURE", "FEATURE", "GONE"]);
    expect(lines).toEqual(["Dropping FEATURE, GONE, LOG_LEVEL (recorded as set with env set on revision 2, in a damaged list) because of --reset-settings; the memory and cpu limits are kept."]);
    expect(result.resetSettings).toEqual({ names: ["FEATURE", "GONE", "LOG_LEVEL"], fromRevision: 2, damaged: true });
    expect(lines.join("\n")).not.toMatch(/debug|=on\b|: on\b/u); // names, never a value ("on", "debug")
    expect(revisionOf(3).envSetSettings ?? []).toEqual([]);
    expect(Object.keys(containerEnv(3))).not.toContain("FEATURE");
  });

  it("a name the deploy passes itself is not among the dropped", async () => {
    await deploy({ env: { A: "1" } });
    await changeEnv({ set: { FEATURE: "on", LOG_LEVEL: "debug" } });
    editRevision(2, (revision) => { revision.envSetSettings = ["FEATURE", "LOG_LEVEL", "LOG_LEVEL"]; });
    const lines: string[] = [];
    await deploy({ env: { A: "1", FEATURE: "mine" }, resetSettings: true }, (line) => lines.push(line));
    expect(settingLines(lines)).toEqual(["Dropping LOG_LEVEL (recorded as set with env set on revision 2, in a damaged list) because of --reset-settings; the memory and cpu limits are kept."]);
  });

  for (const [label, list] of [["a non-NAME holding an escape", ["FEATURE", "not a name\u001b[2J"]], ["a non-string", ["FEATURE", 7]], ["not a list", { FEATURE: true }]] as const) {
    it(`${label}: the Dropping line names none and says every setting recorded as set with env set on that revision was dropped`, async () => {
      const { lines, result, all } = await damaged(list);
      expect(lines).toEqual(["Dropping every setting recorded as set with env set on revision 2 (the list was damaged, so none is named) because of --reset-settings; the memory and cpu limits are kept."]);
      expect(result.resetSettings).toEqual({ names: [], fromRevision: 2, damaged: true });
      expect(all).not.toContain("\u001b");
      expect(Object.keys(containerEnv(3))).not.toContain("FEATURE");
    });
  }
});
