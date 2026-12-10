import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSecretsMac } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ status: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // revisionNamesProvenHere as agent-server makes it (the revision's secrets MAC verifies under this user's key, from the test setup's
  // OMEGA_LOCAL_DEPLOY_KEY) with its Docker half (localDeploymentOwnedHere) a seam: `owned`.
  const revisionNamesProvenHere = async (options: { readonly projectRoot: string; readonly name: string; readonly revision: number }) => {
    const entry = actual.readLocalRecord(options.projectRoot, options.name)?.revisions.find((item) => item.revision === options.revision);
    return entry !== undefined && actual.revisionSecretsProven({ projectRoot: options.projectRoot, name: options.name, revision: entry }) && await local.owned(options) === true;
  };
  return { ...actual, localDockerStatus: local.status, revisionNamesProvenHere };
});
/** A record whose every revision is signed as this machine writes it (withSecretsMac), so its names are proven when Docker's half holds. */
function signed<T extends { readonly revisions: readonly object[] }>(record: T): T {
  return { ...record, revisions: record.revisions.map((entry) => withSecretsMac(entry as never, root, "sample")) };
}
const RUNTIME = { startedAt: "2026-01-02T03:00:00.000Z", uptimeSeconds: 3723, restartCount: 4, image: "example/runtime:current", oomKilled: false };
const UNKNOWN = { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null };
const ID = "a".repeat(64);
let root: string;
function fixture(runtime: unknown = RUNTIME) {
  return { record: { schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123,
    volume: "omega-deploy-sample-data", studio: false, current: 2,
    revisions: [{ revision: 2, status: "live", image: "example/recorded:2", container: "omega-deploy-sample-r2",
      createdAt: "2026-01-01T00:00:00Z", bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) }] },
    container: "omega-deploy-sample-r2", state: "running", url: "http://127.0.0.1:43123", health: { status: 200, body: { status: "ok" } }, runtime };
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
/** The Revisions line's pointer: a command that runs as printed (a read, so no --yes), with this test's --project and --name. */
const see = () => `see omega deploy revisions --local-docker --project ${root} --name sample`;
const revisionsLine = (earlier: string) => `  Revisions  r2 live; 1 earlier: ${earlier}; ${see()}`;
function args(json = false) { return ["status", "--local-docker", "--project", root, "--name", "sample", ...(json ? ["--json"] : [])]; }
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-local-status-cli-"));
  local.status.mockReset();
  // Docker holds this deployment's own container and image unless a test says otherwise (deploy-local-record-proof.ts).
  local.owned.mockReset(); local.owned.mockResolvedValue(true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("local status prints runtime uptime, restarts and image", async () => {
  for (const [runtime, line] of [
    [RUNTIME, "  Runtime    up 1h2m, restarts 4, image example/runtime:current"],
    // A container that has run for seconds says seconds, never "up 0h0m"; then minutes; then hours and minutes; then days and hours.
    [{ ...RUNTIME, uptimeSeconds: 0, restartCount: 0 }, "  Runtime    up 0s, restarts 0, image example/runtime:current"],
    [{ ...RUNTIME, uptimeSeconds: 42 }, "  Runtime    up 42s, restarts 4, image example/runtime:current"],
    [{ ...RUNTIME, uptimeSeconds: 59 * 60 + 59 }, "  Runtime    up 59m, restarts 4, image example/runtime:current"],
    [{ ...RUNTIME, uptimeSeconds: 26 * 3600 + 120 }, "  Runtime    up 1d2h, restarts 4, image example/runtime:current"],
    [{ ...UNKNOWN, image: "example/runtime:partial" }, "  Runtime    image example/runtime:partial"],
    [Object.create(RUNTIME), "  Runtime    unknown"]
  ] as const) {
    local.status.mockResolvedValue(fixture(runtime));
    const run = capture();
    expect(await deployCommand(args(), run.io)).toBe(0);
    expect(run.err).toEqual([]);
    // One block under the headline: a label column, the values aligned.
    expect(run.out).toEqual([
      "sample: revision 2 running, health 200 ok",
      "  URL        http://127.0.0.1:43123", line, "  Revisions  r2 live"
    ]);
    expect(local.status).toHaveBeenLastCalledWith({ projectRoot: root, name: "sample" });
  }
});

it("local status prints runtime unknown and an oom-killed warning when reported", async () => {
  for (const oomKilled of [null, false, true]) {
    local.status.mockResolvedValue(fixture({ ...UNKNOWN, oomKilled }));
    const run = capture();
    expect(await deployCommand(args(), run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(run.out[0]).toBe("sample: revision 2 running, health 200 ok");
    expect(run.out).toContain("  Runtime    unknown");
    expect(run.out.filter((line) => line.includes("oom-killed"))).toEqual(oomKilled ? ["warning: oom-killed"] : []);
  }
  const inherited = Object.assign(Object.create({ runtime: RUNTIME }), fixture());
  delete inherited.runtime;
  local.status.mockResolvedValue(inherited);
  const run = capture();
  expect(await deployCommand(args(), run.io)).toBe(0);
  expect(run.out).toContain("  Runtime    unknown");
});

it("local status JSON carries the runtime object", async () => {
  // Exercise the real status producer through the one mocked export: BASE must fail on missing runtime,
  // rather than a mock pre-supplying the new field to the already-generic JSON emitter.
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(fixture().record));
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ status: "ok" })));
  const docker = vi.fn(async (argv: readonly string[]) => {
    let stdout: string;
    if (argv.includes("{{.State.Status}}")) stdout = "running";
    else if (argv.some((arg) => arg.includes(".Config.Labels"))) stdout = JSON.stringify({ id: ID, labels: {
      [actual.LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"),
      [actual.LABELS.name]: "sample", [actual.LABELS.prefix]: "omega-deploy"
    } });
    else stdout = JSON.stringify({ state: { StartedAt: RUNTIME.startedAt, Running: true, OOMKilled: RUNTIME.oomKilled }, restartCount: RUNTIME.restartCount, image: RUNTIME.image });
    return { code: 0, stdout, stderr: "" };
  });
  local.status.mockImplementation((input: Parameters<typeof actual.localDockerStatus>[0]) => {
    const options = { ...input, docker, now: () => Date.parse("2026-01-02T04:02:03.999Z") };
    return actual.localDockerStatus(options);
  });
  const run = capture();
  expect(await deployCommand(args(true), run.io)).toBe(0);
  expect(run.err).toEqual([]);
  expect(run.out).toHaveLength(1);
  expect(JSON.parse(run.out[0]!).runtime).toEqual(RUNTIME);
  expect(docker.mock.calls.at(-1)?.[0].at(-1)).toBe(ID);
  local.status.mockResolvedValue(fixture({ ...UNKNOWN, oomKilled: true }));
  const unknown = capture();
  expect(await deployCommand(args(true), unknown.io)).toBe(0);
  expect(unknown.out).toHaveLength(1);
  expect(JSON.parse(unknown.out[0]!).runtime).toEqual({ ...UNKNOWN, oomKilled: true });
  expect(unknown.err).toEqual([]);
});

it("local status warns when Docker would not restart the live revision after a crash", async () => {
  const warning = "warning: restart policy is no, so Docker will not restart this revision after a crash; deploy again, or run docker update --restart unless-stopped on its container";
  for (const flagged of [false, true]) {
    local.status.mockResolvedValue({ ...fixture(), ...(flagged ? { restartOnCrash: false } : {}) });
    const run = capture();
    expect(await deployCommand(args(), run.io)).toBe(0);
    expect(run.out.filter((line) => line.startsWith("warning:"))).toEqual(flagged ? [warning] : []);
    expect(run.out).toContain("  Runtime    up 1h2m, restarts 4, image example/runtime:current");
    expect(run.out[1]).toBe(flagged ? warning : "  URL        http://127.0.0.1:43123");
  }
  // An inherited flag is not the status's own and prints nothing.
  local.status.mockResolvedValue(Object.assign(Object.create({ restartOnCrash: false }), fixture()));
  const inherited = capture();
  expect(await deployCommand(args(), inherited.io)).toBe(0);
  expect(inherited.out.some((line) => line.startsWith("warning:"))).toBe(false);
  local.status.mockResolvedValue({ ...fixture(), restartOnCrash: false });
  const json = capture();
  expect(await deployCommand(args(true), json.io)).toBe(0);
  expect(JSON.parse(json.out[0]!).restartOnCrash).toBe(false);
});

it("local status prints draining for a revision that refuses /health while it drains, read by the refusal's code", async () => {
  for (const [health, word] of [
    [{ status: 503, body: { status: "draining" } }, "health 503 draining"],
    [{ status: 503, body: { error: { code: "server_closing", message: "This agent server is draining; retry shortly." } } }, "health 503 draining"],
    [{ status: 503, body: { error: { code: "server_closing", message: "any other wording" } } }, "health 503 draining"],
    [{ status: 503, body: { error: { code: "rate_limited" } } }, "health 503 "],
    [{ status: 500, body: { error: { code: "server_closing" } } }, "health 500 "],
    [{ status: 503, body: Object.create({ error: { code: "server_closing" } }) }, "health 503 "]
  ] as const) {
    local.status.mockResolvedValue({ ...fixture(), health });
    const run = capture();
    // A revision whose /health is not 200 exits 1 (the status rule is unchanged); only the word after the code is under test.
    expect(await deployCommand(args(), run.io)).toBe(1);
    expect(run.out[0]).toBe(`sample: revision 2 running, ${word}`);
  }
});

it("local status prints the retired revision as draining while its container still runs, from the real status producer", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const retired = "d".repeat(64), directory = path.join(root, ".omega", "deploy", "local", "sample");
  const base = fixture().record;
  const record = { ...base, retiring: { revision: 1, containerId: retired }, revisions: [
    { ...base.revisions[0]!, revision: 1, status: "replaced", image: "example/recorded:1", container: "omega-deploy-sample-r1" }, base.revisions[0]!] };
  mkdirSync(directory, { recursive: true });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ status: "ok" })));
  let retiredState: { code: number; stdout: string; stderr: string } = { code: 0, stdout: "running\n", stderr: "" };
  const docker = vi.fn(async (argv: readonly string[]) => argv.at(-1) === retired ? retiredState
    : { code: 0, stdout: argv.includes("{{.State.Status}}") ? "running" : "", stderr: "" });
  local.status.mockImplementation((input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }));
  const run = async (json: boolean) => { const out = capture(); expect(await deployCommand(args(json), out.io)).toBe(0); expect(out.err).toEqual([]); return out.out; };
  const { retiring: _retiring, ...today } = record;
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(today));
  const todayText = await run(false), todayJson = JSON.parse((await run(true))[0]!) as Record<string, unknown>;
  expect(todayText.at(-1)).toBe(revisionsLine("1 replaced"));
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record));
  // No deploy is stopping it: the retired container was left running. A restart holding the lifecycle lock stops nothing either.
  writeFileSync(path.join(directory, "lifecycle-lock.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now(), op: "deploy", owner: "00000000-0000-4000-8000-000000000000" }));
  expect(await run(false)).toEqual([...todayText.slice(0, -1), revisionsLine("1 retired, still running (the next deploy stops it)")]);
  const stuck = JSON.parse((await run(true))[0]!) as Record<string, unknown>;
  expect(stuck.retiredRunning).toEqual({ revision: 1 });
  expect(Object.hasOwn(stuck, "draining")).toBe(false);
  // A deploy's reclaim writes its marker while it stops the retired container: it drains.
  writeFileSync(path.join(directory, "retired-stop.json"), JSON.stringify({ revision: 1, containerId: retired, pid: process.pid, startedAt: new Date().toISOString(), windowS: 30 }));
  expect(await run(false)).toEqual([...todayText.slice(0, -1), revisionsLine("1 draining (stop window 30 s)")]);
  const json = JSON.parse((await run(true))[0]!) as Record<string, unknown>;
  expect(json.draining).toEqual({ revision: 1, drainSeconds: 30 });
  expect(Object.hasOwn(json, "retiredRunning")).toBe(false);
  expect(json.record).toEqual(record);
  // Once the stop has returned (its marker gone) and the container has stopped (or cannot be read), the output is today's, with no added field.
  rmSync(path.join(directory, "retired-stop.json"));
  for (const answer of [{ code: 0, stdout: "exited\n", stderr: "" }, { code: 1, stdout: "", stderr: "Error: No such container" }]) {
    retiredState = answer;
    expect(await run(false)).toEqual(todayText);
    expect(JSON.parse((await run(true))[0]!)).toEqual({ ...todayJson, record });
  }
});

it("local status prints draining without a window when none is known, a retired container left running, and ignores inherited fields", async () => {
  const base = fixture();
  const record = { ...base.record, revisions: [{ ...base.record.revisions[0]!, revision: 1, status: "replaced" }, base.record.revisions[0]!] };
  for (const [status, line] of [
    [{ ...base, record, draining: { revision: 1 } }, revisionsLine("1 draining")],
    [{ ...base, record, retiredRunning: { revision: 1 } }, revisionsLine("1 retired, still running (the next deploy stops it)")],
    [{ ...base, record, retiredRunning: { revision: 2 } }, revisionsLine("1 replaced")],
    [Object.assign(Object.create({ draining: { revision: 1, drainSeconds: 30 } }), { ...base, record }), revisionsLine("1 replaced")],
    [Object.assign(Object.create({ retiredRunning: { revision: 1 } }), { ...base, record }), revisionsLine("1 replaced")]
  ] as const) {
    local.status.mockResolvedValue(status);
    const run = capture();
    expect(await deployCommand(args(), run.io)).toBe(0);
    expect(run.out.at(-1)).toBe(line);
  }
});

it("local status names the live revision's limits on one line, and --json carries them as limits (null for no limit)", async () => {
  // The real status producer reads the limits from the record; only Docker and /health are faked.
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ status: "ok" })));
  const docker = vi.fn(async (argv: readonly string[]) => ({ code: 0, stdout: argv.includes("{{.State.Status}}") ? "running" : "", stderr: "" }));
  local.status.mockImplementation((input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }));
  for (const [resources, line, limits] of [
    [{ memory: "768m" }, "  Limits     memory 768m, cpus no limit", { memory: "768m", cpus: null }],
    [{ memory: "1g", cpus: 1.5 }, "  Limits     memory 1g, cpus 1.5", { memory: "1g", cpus: 1.5 }],
    [undefined, "  Limits     memory no limit, cpus no limit", { memory: null, cpus: null }]
  ] as const) {
    const record = fixture().record;
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ ...record,
      revisions: record.revisions.map((item) => resources === undefined ? item : { ...item, resources }) }));
    const run = capture();
    expect(await deployCommand(args(), run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(run.out.slice(1, 5)).toEqual(["  URL        http://127.0.0.1:43123", "  Runtime    unknown", line, "  Revisions  r2 live"]);
    const json = capture();
    expect(await deployCommand(args(true), json.io)).toBe(0);
    expect(JSON.parse(json.out[0]!).limits).toEqual(limits);
  }
});

it("local status names the recorded secret names the next change needs, names only, on a Secrets line", async () => {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  const record = fixture().record;
  const withEnvironment = (environment: unknown) => ({ ...record, revisions: record.revisions.map((item) => ({ ...item, environment })) });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(signed(withEnvironment({ env: { LOG_LEVEL: "debug" }, secrets: ["API_KEY", "DB_URL"] }))));
  // status reads the same record from disk; the mock hands it over as the deployer would.
  local.status.mockResolvedValue({ ...fixture(), record: withEnvironment({ env: { LOG_LEVEL: "debug" }, secrets: ["API_KEY", "DB_URL"] }) });
  const run = capture();
  expect(await deployCommand(args(), run.io)).toBe(0);
  // The names and one hint (round 11): a plain next deploy reads no recorded name from the environment, so each is passed with --secret.
  expect(run.out).toContain("  Secrets    API_KEY, DB_URL (no kept values; pass --secret for each on the next deploy)");
  // Names only: a setting's name is on the Settings line (the recorded environment, by name), never a value; the Secrets line sits
  // between the settings (or limits, or runtime) and the revisions.
  expect(run.out).toContain(`  Settings   LOG_LEVEL (values: omega deploy env list --local-docker --project ${root} --name sample)`);
  expect(run.out.join("\n")).not.toContain("debug");
  expect(run.out.indexOf("  Revisions  r2 live")).toBe(run.out.findIndex((line) => line.startsWith("  Secrets")) + 1);
  // Every label's values start in the same column.
  const block = run.out.filter((line) => /^ {2}[A-Z][a-z]+ {2,}\S/.test(line));
  expect(new Set(block.map((line) => /^ {2}[A-Za-z]+ +/.exec(line)![0].length)).size).toBe(1);
  // None recorded: no line.
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(withEnvironment({ env: {}, secrets: [] })));
  const none = capture();
  expect(await deployCommand(args(), none.io)).toBe(0);
  expect(none.out.some((line) => line.startsWith("  Secrets"))).toBe(false);
  // --json is unchanged by the text block.
  const json = capture();
  expect(await deployCommand(args(true), json.io)).toBe(0);
  expect(Object.hasOwn(JSON.parse(json.out[0]!), "secrets")).toBe(false);
});

it("local status of a deployment not proven to be this machine's says secrets are recorded but prints none of their names", async () => {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  const record = fixture().record;
  const planted = { ...record, revisions: record.revisions.map((item) => ({ ...item, environment: { env: {}, secrets: ["PLANTED_CLOUD_KEY", "OTHER_KEY"] } })) };
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(planted));
  local.status.mockResolvedValue({ ...fixture(), record: planted });
  local.owned.mockResolvedValue(false);
  const run = capture();
  expect(await deployCommand(args(), run.io)).toBe(0);
  expect(run.out).toContain("  Secrets    recorded, names not shown: the live revision is not proven written on this machine" +
    " (pass each with --secret NAME on the next deploy, or it is dropped)");
  expect(run.out.join("\n")).not.toMatch(/PLANTED_CLOUD_KEY|OTHER_KEY/u);
  expect(run.err).toEqual([]);
  // Docker's half alone does not prove names a revision without a secrets MAC lists: still withheld.
  local.owned.mockResolvedValue(true);
  const unsigned = capture();
  expect(await deployCommand(args(), unsigned.io)).toBe(0);
  expect(unsigned.out.join("\n")).not.toMatch(/PLANTED_CLOUD_KEY|OTHER_KEY/u);
  // Proven (signed here, and Docker's half holds), the same names are listed, with the hint for the next deploy.
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(signed(planted)));
  const proven = capture();
  expect(await deployCommand(args(), proven.io)).toBe(0);
  expect(proven.out).toContain("  Secrets    PLANTED_CLOUD_KEY, OTHER_KEY (no kept values; pass --secret for each on the next deploy)");
});

it("local status collapses the revisions to the live one and counts of the earlier ones, with the command that lists them", async () => {
  const base = fixture();
  const item = (revision: number, status: string, extra: Record<string, unknown> = {}) => ({ ...base.record.revisions[0]!, revision, status, container: `omega-deploy-sample-r${revision}`, ...extra });
  const record = { ...base.record, current: 11, revisions: [
    ...[1, 2, 3].map((n) => item(n, "replaced", { imageRemoved: true })), item(4, "failed", { imageRemoved: true }),
    ...[5, 6, 7, 8, 9, 10].map((n) => item(n, "replaced")), item(11, "live")] };
  local.status.mockResolvedValue({ ...base, record });
  const run = capture();
  expect(await deployCommand(args(), run.io)).toBe(0);
  // A failed revision counts as failed even when its image was removed; "image removed" counts the revisions that went live and lost their image.
  expect(run.out.at(-1)).toBe(`  Revisions  r11 live; 10 earlier: 6 replaced, 3 image removed, 1 failed; see omega deploy revisions --local-docker --project ${root} --name sample`);
  expect(run.out.join("\n")).not.toMatch(/r1 replaced|r5 replaced/);
  // A single failed earlier revision, and none earlier.
  local.status.mockResolvedValue({ ...base, record: { ...record, current: 2, revisions: [item(1, "failed"), item(2, "live")] } });
  const failed = capture();
  expect(await deployCommand(args(), failed.io)).toBe(0);
  expect(failed.out.at(-1)).toBe(`  Revisions  r2 live; 1 earlier: 1 failed; ${see()}`);
});

it("local status after a real stop says stopped with when, as --json's record.stopped does, never running, health 200 ok; after start it says running again", async () => {
  // The real status producer reads the record each stop and start write (record.stopped), Docker's state and /health, through the one mocked export.
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const directory = path.join(root, ".omega", "deploy", "local", "sample"), at = "2026-11-25T10:00:00.000Z";
  mkdirSync(directory, { recursive: true });
  const base = fixture().record;
  const write = (stopped: unknown) => writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ ...base, stopped }));
  // A managed stop pauses the deployment inside its boot: the container keeps running and /health still answers 200 "ok", with stopped set.
  let containerState = "running", healthBody: Record<string, unknown> = { status: "ok", stopped: null };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(healthBody)));
  const docker = vi.fn(async (argv: readonly string[]) => ({ code: 0, stdout: argv.includes("{{.State.Status}}") ? containerState : "", stderr: "" }));
  local.status.mockImplementation((input: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...input, docker }));
  const run = async (json: boolean) => { const out = capture(); const code = await deployCommand(args(json), out.io); expect(out.err).toEqual([]); return { code, out: out.out }; };
  const start = `start it with: omega deploy start --local-docker --project ${root} --name sample`;
  const stoppedHeadline = `sample: stopped at ${at} (new runs refused); ${start}`;

  // CONTROL: running before the stop.
  write(null);
  const before = await run(false);
  expect(before.out[0]).toBe("sample: revision 2 running, health 200 ok");
  expect(before.code).toBe(0);

  for (const [label, state, body] of [
    ["managed (the boot keeps running, /health 200 says stopped)", "running", { status: "ok", stopped: { at } }],
    ["unmanaged (the container itself is stopped)", "exited", { status: "ok" }]
  ] as const) {
    write({ at, by: "omega deploy", cancelInFlight: false });
    containerState = state; healthBody = body;
    const text = await run(false), json = await run(true);
    const status = JSON.parse(json.out[0]!) as { record: { stopped: { at: string } } };
    expect(status.record.stopped.at, label).toBe(at);
    expect(text.out[0], label).toBe(stoppedHeadline);
    expect(text.out.join("\n"), label).not.toMatch(/running, health 200 ok/);
    // A stopped deployment refuses new runs, so status is not a passed check, in text and in --json alike.
    expect(text.code, label).toBe(1);
    expect(json.code, label).toBe(1);
  }

  // A stop (or start) written to the record but not confirmed by the boot (pendingDelivery, as --json prints it): status says so and
  // points at the stop again (a start is refused until it is), never "new runs refused".
  for (const op of ["stop", "resume"]) {
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ ...base, stopped: { at, by: "omega deploy", cancelInFlight: false }, pendingDelivery: { op, at } }));
    containerState = "running"; healthBody = { status: "ok", stopped: null };
    const unconfirmed = await run(false), json = await run(true);
    expect((JSON.parse(json.out[0]!) as { record: { pendingDelivery: unknown } }).record.pendingDelivery, op).toEqual({ op, at });
    expect(unconfirmed.out[0], op).toBe(`sample: stopped at ${at}, but the last stop or start was not confirmed; run it again: omega deploy stop --local-docker --project ${root} --name sample --yes`);
    expect(unconfirmed.out.join("\n"), op).not.toMatch(/running, health 200 ok|new runs refused/);
    expect(unconfirmed.code, op).toBe(1);
  }

  // A planted record's text is never echoed: an at that is not a timestamp leaves the time out.
  write({ at: "\u001b[31mnot a time", by: "\u001b]0;evil\u0007", cancelInFlight: false });
  containerState = "running"; healthBody = { status: "ok", stopped: { at } };
  const planted = await run(false);
  // Its actor is not omega deploy, so start needs --yes for it: the printed command carries it, and the actor's planted text is left out.
  expect(planted.out[0]).toBe(`sample: stopped (new runs refused); review it, then resume with: ${start.replace(/^start it with: /u, "")} (start asks for --yes to clear this stop)`);
  expect(planted.out.join("\n")).not.toMatch(/evil|not a time|\u001b/);

  // CONTROL: running again after start (start writes stopped: null).
  write(null);
  containerState = "running"; healthBody = { status: "ok", stopped: null };
  const after = await run(false);
  expect(after.out).toEqual(before.out);
  expect(after.code).toBe(0);
});
