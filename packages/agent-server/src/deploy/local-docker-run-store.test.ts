// `omega deploy --local-docker --run-store postgres`: the deployer provisions ONE Postgres container per deployment and hands
// serve its URL through OMEGA_STUDIO_RUN_STORE_URL. Scripted docker only (stateful: containers, volumes, networks); the live
// proof comes once serve's Postgres run store (OMEGA_STUDIO_RUN_STORE_URL) is composed with this lane.
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, STORE_IN_IMAGE, PROJECT_DIR_IN_IMAGE, CONTAINER_GRACE_MS } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { localDockerLogs, teardownLocalDocker } from "./local-docker-ops.js";
import { LABELS, LocalDeployError, localNames, readLocalRecord, recordDirectory, tokenFileOf } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = "sdpg";
const NAME = "fixture";
const NAMES = localNames(PREFIX, NAME);
const PG_CONTAINER = `${PREFIX}-${NAME}-pg`;
const PG_VOLUME = `${PREFIX}-${NAME}-pgdata`;
const NETWORK = `${PREFIX}-${NAME}-net`;
// The pin CI already uses for its Postgres service (.github/workflows/ci.yml).
const PG_IMAGE = "postgres:16.15-bookworm@sha256:0ea6700a3b4f0ae6ce746519073558aed4d88a79d8d07622a9a644946c7319c4";
const URL_ENV = "OMEGA_STUDIO_RUN_STORE_URL";
const IMAGE_URI = `registry.example.com/team/agent@sha256:${"b".repeat(64)}`;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
type Labels = Record<string, string>;
interface Item { labels: Labels; running: boolean; id: string; args: readonly string[]; env: Readonly<Record<string, string>> }

const labelsFrom = (args: readonly string[]): Labels => Object.fromEntries(args.flatMap((arg, index) => {
  if (arg !== "--label") return [];
  const text = args[index + 1]!, at = text.indexOf("=");
  return [[text.slice(0, at), text.slice(at + 1)]];
}));
const valueOf = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];
const valuesOf = (args: readonly string[], flag: string) => args.flatMap((arg, index) => arg === flag ? [args[index + 1]!] : []);

function fakeDocker() {
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  const containers = new Map<string, Item>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const networks = new Map<string, { labels: Labels; id: string }>();
  const images = new Set<string>();
  let serial = 0, revision = 1;
  const id = () => String(++serial).padStart(64, "0");
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5).replace(/^\^|\$$/g, ""));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const servingImage = { Id: "sha256:caller", RepoTags: [], Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT },
    Entrypoint: ["omega"], Cmd: ["serve", "--project", PROJECT_DIR_IN_IMAGE, "--host", "0.0.0.0", "--port", "8080", "--store", STORE_IN_IMAGE, "--grace-ms", String(CONTAINER_GRACE_MS), "--studio"] } };
  const docker: DockerRunner = async (args: readonly string[], options: DockerCallOptions = {}) => {
    calls.push({ args: [...args], env: { ...(options.env ?? {}) } });
    const out = (stdout: string): DockerResult => ({ ...OK, stdout });
    const missing = (what: string): DockerResult => ({ code: 1, stdout: "", stderr: `Error: No such ${what}` });
    const format = valueOf(args, "--format") ?? "";
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === IMAGE_URI) return out(JSON.stringify([servingImage]));
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) return out(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT }, Env: ["NODE_VERSION=22.23.3"] } }]));
      const tag = [...images].find((item) => item === args.at(-1) || `sha256:${createHash("sha256").update(item).digest("hex")}` === args.at(-1));
      return tag === undefined ? missing("image") : out(JSON.stringify({ id: `sha256:${createHash("sha256").update(tag).digest("hex")}`, labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME }, tags: [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") return out([...images].map((image) => format === "{{.ID}}" ? `sha256:${createHash("sha256").update(image).digest("hex")}` : format === "{{.Tag}}" ? image.split(":")[1]! : image).join("\n"));
    if (args[0] === "image" && args[1] === "rm") { for (const ref of args.slice(2)) for (const tag of images) if (tag === ref || `sha256:${createHash("sha256").update(tag).digest("hex")}` === ref) images.delete(tag); return OK; }
    if (args[0] === "build") { images.add(valueOf(args, "--tag")!); return OK; }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return out(JSON.stringify({ format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] }));
    if (args[0] === "network" && args[1] === "ls") return out([...networks].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    if (args[0] === "network" && args[1] === "create") { const name = args.at(-1)!; if (!networks.has(name)) networks.set(name, { labels: labelsFrom(args), id: id() }); return out(name); }
    if (args[0] === "network" && args[1] === "inspect") { const item = networks.get(args.at(-1)!); return item === undefined ? missing("network") : out(JSON.stringify(format === "{{json .Labels}}" ? item.labels : { id: item.id, labels: item.labels })); }
    if (args[0] === "network" && args[1] === "rm") { for (const ref of args.slice(2)) for (const [name, item] of networks) if (name === ref || item.id === ref) networks.delete(name); return OK; }
    if (args[0] === "volume" && args[1] === "ls") return out([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    if (args[0] === "volume" && args[1] === "create") { const name = args.at(-1)!; if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${++serial}` }); return out(name); }
    if (args[0] === "volume" && args[1] === "inspect") { const item = volumes.get(args.at(-1)!); return item === undefined ? missing("volume") : out(JSON.stringify(format === "{{json .Labels}}" ? item.labels : { createdAt: item.createdAt, labels: item.labels })); }
    if (args[0] === "volume" && args[1] === "rm") { for (const ref of args.slice(2).filter((arg) => !arg.startsWith("-"))) volumes.delete(ref); return OK; }
    if (args[0] === "container" && args[1] === "ls") return out([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    if ((args[0] === "container" && args[1] === "inspect") || args[0] === "inspect") {
      const ref = args.at(-1)!;
      const item = containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref);
      if (item === undefined) return missing("container");
      if (format.includes("Health")) return out(`${item.running ? "healthy" : "unhealthy"}\n`);
      if (format.includes(".Id")) return out(JSON.stringify({ id: item.id, labels: item.labels }));
      if (format.includes("Labels")) return out(JSON.stringify(item.labels));
      return out(format.includes("RestartCount") ? `${item.running} 0\n` : `${item.running}\n`);
    }
    if ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") {
      const labels = labelsFrom(args), name = valueOf(args, "--name")!, created = id();
      if (containers.has(name)) return { code: 125, stdout: "", stderr: `Conflict. The container name "/${name}" is already in use` };
      containers.set(name, { labels, running: args[0] === "run", id: created, args: [...args], env: { ...(options.env ?? {}) } });
      if (labels[LABELS.revision] !== undefined) revision = Number(labels[LABELS.revision]);
      return out(created);
    }
    if (args[0] === "stop" || args[0] === "start") { const item = containers.get(args.at(-1)!) ?? [...containers.values()].find((value) => value.id === args.at(-1)); if (item !== undefined) item.running = args[0] === "start"; return OK; }
    if (args[0] === "rm") { for (const ref of args.slice(1).filter((arg) => !arg.startsWith("-"))) for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name); return OK; }
    if (args[0] === "logs") { afterLogs?.(); return out(containerOutput); }
    if (args[0] === "pull" || (args[0] === "image" && args[1] === "prune")) return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return { docker: loopbackGateFake(controlExecFake().wrap(docker)), calls, containers, volumes, networks, images, revision: () => revision };
}

let temporary: string, project: string, fake: ReturnType<typeof fakeDocker>, logs: string[];
// What `docker logs` prints for a container (empty unless a test sets it), and what runs when it is read.
let containerOutput = "";
let afterLogs: (() => void) | undefined;
const deploy = (extra: Record<string, unknown> = {}) => deployLocalDocker({ projectPath: project, name: NAME, prefix: PREFIX, port: 43123, healthTimeoutMs: 1, docker: fake.docker, log: (line: string) => logs.push(line), ...extra } as never);
const teardown = (keepData = false) => teardownLocalDocker({ projectRoot: project, name: NAME, prefix: PREFIX, keepData, docker: fake.docker });
const passwordFile = () => path.join(path.dirname(tokenFileOf(project, NAME)), "postgres-password");
const runs = (name: string) => fake.calls.filter((call) => call.args[0] === "run" && valueOf(call.args, "--name") === name);
const serveRun = (revision: number) => fake.calls.filter((call) => (call.args[0] === "run" || call.args[0] === "create") && valueOf(call.args, "--name") === NAMES.container(revision)).at(-1)!;

beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-run-store-"));
  project = path.join(temporary, "project");
  await cp(FIXTURE, project, { recursive: true });
  fake = fakeDocker();
  logs = [];
  containerOutput = ""; afterLogs = undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).endsWith("/health")
    ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: fake.revision() } }
    : { entries: [{ id: "greet", status: "ready", loadError: null }] })));
});
afterEach(async () => { vi.unstubAllGlobals(); await rm(temporary, { recursive: true, force: true }); });

describe("deployLocalDocker with runStore postgres", () => {
  it("creates one pinned Postgres container with its own volume on the deployment network, unpublished, health-checked", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    const pg = fake.containers.get(PG_CONTAINER)!;
    expect(pg.args.at(-1)).toBe(PG_IMAGE);
    expect(valueOf(pg.args, "--restart")).toBe("unless-stopped");
    expect(valueOf(pg.args, "--network")).toBe(NETWORK);
    expect(pg.args).not.toContain("--publish");
    expect(pg.args).not.toContain("-p");
    expect(valuesOf(pg.args, "--volume")).toEqual([`${PG_VOLUME}:/var/lib/postgresql/data`]);
    expect(valueOf(pg.args, "--health-cmd")).toMatch(/pg_isready/);
    expect(pg.labels).toMatchObject({ [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME });
    expect(pg.labels[LABELS.owner]).toMatch(/^[0-9a-f]{64}$/);
    expect(fake.volumes.get(PG_VOLUME)?.labels).toMatchObject({ [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.owner]: pg.labels[LABELS.owner] });
    expect(fake.networks.get(NETWORK)?.labels).toMatchObject({ [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.owner]: pg.labels[LABELS.owner] });
    // The serve container is on the same network and no other Postgres exists.
    expect(valueOf(serveRun(1).args, "--network")).toBe(NETWORK);
    expect([...fake.containers.keys()].filter((name) => name.endsWith("-pg"))).toEqual([PG_CONTAINER]);
  });

  it("generates a 32-byte base64url password beside the token, mode 0600, and keeps it out of argv, logs, the result and the record", async () => {
    const result = await deploy({ runStore: { kind: "postgres" } });
    const password = (await readFile(passwordFile(), "utf8")).trim();
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(passwordFile()).mode & 0o777).toBe(0o600);
    expect(path.dirname(passwordFile())).toBe(recordDirectory(project, NAME));
    for (const call of fake.calls) expect(call.args.join("\n")).not.toContain(password);
    expect(logs.join("\n")).not.toContain(password);
    expect(JSON.stringify(result)).not.toContain(password);
    expect(await readFile(path.join(recordDirectory(project, NAME), "deployment.json"), "utf8")).not.toContain(password);
    // The Postgres container learns it by environment name, like every other secret.
    expect(valuesOf(fake.containers.get(PG_CONTAINER)!.args, "--env")).toContain("POSTGRES_PASSWORD");
    expect(fake.containers.get(PG_CONTAINER)!.env.POSTGRES_PASSWORD).toBe(password);
  });

  it("gives serve OMEGA_STUDIO_RUN_STORE_URL through docker's environment, never an argument or the record", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    const password = (await readFile(passwordFile(), "utf8")).trim();
    const serve = serveRun(1);
    expect(serve.env[URL_ENV]).toBe(`postgres://omega:${password}@${PG_CONTAINER}:5432/omega?sslmode=disable`);
    expect(valuesOf(serve.args, "--env")).toContain(URL_ENV);
    expect(serve.args.some((arg) => arg.includes("postgres://"))).toBe(false);
    const record = readLocalRecord(project, NAME) as unknown as Record<string, unknown>;
    expect(record).toMatchObject({ runStore: "postgres", postgresContainer: PG_CONTAINER });
    expect(JSON.stringify(record)).not.toContain("postgres://");
  });

  it("a user setting cannot replace the run store URL", async () => {
    await expect(deploy({ runStore: { kind: "postgres" }, env: { [URL_ENV]: "postgres://evil@elsewhere/x" } })).rejects.toThrow(URL_ENV);
    await expect(deploy({ runStore: { kind: "postgres" }, secrets: { [URL_ENV]: "postgres://evil@elsewhere/x" } })).rejects.toThrow(URL_ENV);
  });

  it("a redeploy reuses the Postgres container, volume and password", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    const password = await readFile(passwordFile(), "utf8");
    const pgId = fake.containers.get(PG_CONTAINER)!.id;
    const volume = fake.volumes.get(PG_VOLUME)!.createdAt;
    await deploy({});
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    expect(fake.calls.some((call) => call.args[0] === "rm" && call.args.includes(PG_CONTAINER))).toBe(false);
    expect(fake.containers.get(PG_CONTAINER)!.id).toBe(pgId);
    expect(fake.volumes.get(PG_VOLUME)!.createdAt).toBe(volume);
    expect(await readFile(passwordFile(), "utf8")).toBe(password);
    expect(serveRun(2).env[URL_ENV]).toContain(`@${PG_CONTAINER}:5432/omega?sslmode=disable`);
    expect(readLocalRecord(project, NAME)).toMatchObject({ runStore: "postgres", postgresContainer: PG_CONTAINER });
  });

  it("a redeploy starts a stopped Postgres container instead of creating another", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    fake.containers.get(PG_CONTAINER)!.running = false;
    await deploy({});
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    expect(fake.containers.get(PG_CONTAINER)!.running).toBe(true);
  });

  it("teardown removes the Postgres container and network, and the pgdata volume with the deployment's data", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    const report = await teardown();
    expect(fake.containers.size).toBe(0);
    expect(fake.volumes.has(PG_VOLUME)).toBe(false);
    expect(fake.volumes.has(NAMES.volume)).toBe(false);
    expect(fake.networks.size).toBe(0);
    expect(report.volumes).toEqual(expect.arrayContaining([NAMES.volume, PG_VOLUME]));
  });

  it("teardown --keep-data removes the container but keeps the pgdata volume, like the run store volume", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    await teardown(true);
    expect(fake.containers.has(PG_CONTAINER)).toBe(false);
    expect(fake.volumes.has(PG_VOLUME)).toBe(true);
    expect(fake.volumes.has(NAMES.volume)).toBe(true);
    expect((await readFile(passwordFile(), "utf8")).trim()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // A deploy after keep-data finds the kept data again and starts a new Postgres container on it.
    await deploy({ runStore: { kind: "postgres" } });
    expect(fake.containers.has(PG_CONTAINER)).toBe(true);
    expect(fake.volumes.get(PG_VOLUME)).toBeDefined();
  });

  it.each([["sqlite", "postgres"], ["postgres", "sqlite"]] as const)("refuses to switch a %s deployment to %s, before any docker change", async (from, to) => {
    await deploy(from === "postgres" ? { runStore: { kind: "postgres" } } : {});
    const before = fake.calls.length;
    await expect(deploy({ runStore: { kind: to } })).rejects.toThrow(/run store.*migration is out of scope/i);
    expect(fake.calls.slice(before).filter((call) => ["run", "create", "rm", "stop", "start", "build"].includes(call.args[0]!) ||
      (["volume", "network"].includes(call.args[0]!) && ["create", "rm"].includes(call.args[1]!)))).toEqual([]);
    expect(readLocalRecord(project, NAME)?.current).toBe(1);
  });

  it("an explicit sqlite run store is the default: no Postgres, no network, no URL", async () => {
    await deploy({ runStore: { kind: "sqlite" } });
    await deploy({});
    expect(fake.containers.has(PG_CONTAINER)).toBe(false);
    expect(fake.networks.size).toBe(0);
    expect(serveRun(2).env[URL_ENV]).toBeUndefined();
    expect(valuesOf(serveRun(2).args, "--env")).not.toContain(URL_ENV);
    expect(serveRun(2).args).not.toContain("--network");
    expect(Object.hasOwn(readLocalRecord(project, NAME) as object, "runStore")).toBe(false);
  });

  it("refuses an unknown run store kind before any docker call", async () => {
    await expect(deploy({ runStore: { kind: "mysql" } })).rejects.toThrow(/--run-store must be sqlite or postgres/);
    expect(fake.calls).toEqual([]);
  });

  it("--image-uri accepts runStore postgres the same way", async () => {
    const result = await deploy({ imageUri: IMAGE_URI, runStore: { kind: "postgres" } }) as { revision: number };
    const password = (await readFile(passwordFile(), "utf8")).trim();
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    expect(fake.containers.get(PG_CONTAINER)!.args.at(-1)).toBe(PG_IMAGE);
    const serve = serveRun(result.revision);
    expect(valueOf(serve.args, "--network")).toBe(NETWORK);
    expect(serve.env[URL_ENV]).toBe(`postgres://omega:${password}@${PG_CONTAINER}:5432/omega?sslmode=disable`);
    expect(serve.args.some((arg) => arg.includes(password))).toBe(false);
    expect(readLocalRecord(project, NAME)).toMatchObject({ runStore: "postgres", postgresContainer: PG_CONTAINER });
    await teardown();
    expect(fake.containers.size).toBe(0);
    expect(fake.volumes.size).toBe(0);
  });

  // Managed revisions run on a Postgres run store (their gates are one transaction there), so a managed deploy with --run-store postgres is no
  // longer refused: it creates the deployment's one Postgres container like an unmanaged one. The managed lifecycle itself is in
  // local-docker-managed-run-store.test.ts.
  it("a managed deploy (the CLI default) with runStore postgres is no longer refused: it creates the deployment's Postgres container", async () => {
    await deploy({ runStore: { kind: "postgres" }, managedRevision: { expectedAdmissionGeneration: 0 } }).catch(() => undefined);
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    expect(readLocalRecord(project, NAME)).toMatchObject({ runStore: "postgres", postgresContainer: PG_CONTAINER });
  });

  it("an unmanaged postgres deployment can be redeployed managed on the same store: no refusal, no second Postgres container", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    await deploy({ managedRevision: { expectedAdmissionGeneration: 0 } }).catch(() => undefined);
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    expect([...fake.containers.keys()].filter((name) => name.endsWith("-pg"))).toEqual([PG_CONTAINER]);
    expect(readLocalRecord(project, NAME)).toMatchObject({ runStore: "postgres", postgresContainer: PG_CONTAINER });
  });

  it("a failed first deploy leaves no Postgres container behind it that a retry would duplicate", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unreachable"); }));
    await expect(deploy({ runStore: { kind: "postgres" } })).rejects.toThrow();
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).endsWith("/health")
      ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: fake.revision() } } : { entries: [{ id: "greet", status: "ready", loadError: null }] })));
    await deploy({ runStore: { kind: "postgres" } });
    expect([...fake.containers.keys()].filter((name) => name.endsWith("-pg"))).toEqual([PG_CONTAINER]);
  });
});

describe("a failed revision of a postgres deployment holds no run store secret", () => {
  it("LOGS-LOCAL-REVISION-MASK-RUN-STORE a container that prints the run store URL, its password or the mask key leaves none of them in the kept log, the error, its output or logs --revision", async () => {
    await deploy({ runStore: { kind: "postgres" } });
    const env = serveRun(1).env, url = env[URL_ENV]!, maskKey = env.OMEGA_RUN_STORE_MASK_KEY!;
    const password = (await readFile(passwordFile(), "utf8")).trim();
    expect(url).toContain(password);
    expect(maskKey).toBeTruthy();
    // Printed bare as well as inside the URL, so only the values themselves can be masked.
    containerOutput = `connecting to ${url}\nauth ${password} refused\nmask key ${maskKey}\nError: boom\n`;
    // Revision 2 never answers health; once its output is read (it has failed), revision 1 answers again.
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unreachable"); }));
    afterLogs = () => { vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).endsWith("/health")
      ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: 1 } } : { entries: [{ id: "greet", status: "ready", loadError: null }] }))); };
    const failure = await deploy({ runStore: { kind: "postgres" } }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalDeployError);
    const { message, logs: output } = failure as LocalDeployError;
    const kept = await readFile(path.join(recordDirectory(project, NAME), "revision-r2.log"), "utf8");
    const lines: string[] = [];
    for await (const event of localDockerLogs({ projectRoot: project, name: NAME, prefix: PREFIX, revision: 2, docker: fake.docker } as never)) if (event.kind === "line") lines.push(event.line);
    expect(kept).toContain("Error: boom");
    for (const text of [message, output ?? "", kept, lines.join("\n")]) {
      for (const value of [password, maskKey, url]) expect(text).not.toContain(value);
    }
  });
});
