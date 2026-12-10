// Round 5 of the release command's lines: the deploy summary no longer repeats the release run (the progress told it once) and ends with a
// "Next steps" block (curl the health URL with the token read into a header, logs, teardown without --yes) that carries a non-default --project and --prefix; env set and env unset
// say, before the deployer's progress, which revision they start (round 10: their result is one line, then the To undo line), and say nothing of a revision when an
// unset changes nothing. --json stays unchanged. The deployer is replaced by a mock, as in deploy-release-r4.test.ts.
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ status: vi.fn(), deploy: vi.fn(), scale: vi.fn(), env: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // The env proof seams (deploy-env.ts asks them before the deployer, which is a seam here): proven.
  return { ...actual, refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true, localDockerStatus: local.status, deployLocalDocker: local.deploy, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.env };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const TOKEN = "Tk3_-" + "b".repeat(38);
const RELEASE = { command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" };
const URL_ = "http://127.0.0.1:43123";
let root: string, directory: string;
function revision(n: number, status: string, extra: Record<string, unknown> = {}) {
  return { revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z", status,
    bundleSha256: String(n % 10).repeat(64), contentSha256: "c".repeat(64), ...extra };
}
function record(extra: Record<string, unknown> = {}) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 2,
    revisions: [revision(1, "replaced"), revision(2, "live")], ...extra };
}
const keep = (extra: Record<string, unknown>) => writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record(extra)));
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const lines = (out: string[]) => out.join("\n").split("\n");
// A first deploy (no revision replaced): the summary that ends with the next steps. A deploy that replaced one prints a short summary.
const deployed = (extra: Record<string, unknown> = {}) => ({ name: NAME, revision: 3, previousRevision: null, url: URL_, port: 43123, container: "omega-deploy-sample-r3",
  image: "omega-deploy-sample:r3", volume: "v", tokenFile: "/tmp/token", studioUrl: null, entries: [], ...extra });
const changed = { name: NAME, revision: 3, previousRevision: 2, url: URL_ };
const envArgs = (...rest: string[]) => ["env", ...rest.slice(0, 1), "--local-docker", "--project", root, "--name", NAME, ...rest.slice(1)];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-release-r5-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  keep({});
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
  for (const mock of Object.values(local)) mock.mockReset();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("the deploy summary", () => {
  // The working directory is the fixture project, so a project argument that names it is no scope to print; `other` is a second project.
  const here = () => vi.spyOn(process, "cwd").mockReturnValue(FIXTURE);
  const other = () => { const dir = path.join(root, "other-project"); cpSync(FIXTURE, dir, { recursive: true }); return dir; };
  const run = async (args: string[], result: Record<string, unknown> = deployed()) => {
    local.deploy.mockResolvedValue(result);
    const out = capture();
    expect(await deployCommand(["--local-docker", ...args], out.io), out.err.join("\n")).toBe(0);
    return lines(out.out);
  };

  it("does not repeat the release run, which the progress already told once", async () => {
    const text = await run(["--project", FIXTURE, "--name", NAME], deployed({ release: { seconds: 1.3, exitCode: 0 } }));
    expect(text.filter((line) => /Release command ran/u.test(line))).toEqual([]);
  });

  it("ends with the next steps: curl the health URL with the token file, the logs, and the teardown, which asks before it removes anything (no --yes)", async () => {
    const text = await run(["--project", FIXTURE, "--name", NAME]);
    expect(text.slice(-4)).toEqual(["  Next steps",
      `    printf 'Authorization: Bearer %s\\n' "$(cat /tmp/token)" | curl -H @- ${URL_}/health`,
      `    omega deploy logs --local-docker --project ${FIXTURE} --name sample`,
      `    omega deploy teardown --local-docker --project ${FIXTURE} --name sample`]);
  });

  it("ends with the next steps even after a release run, and the release run adds no line of its own", async () => {
    const text = await run(["--project", FIXTURE, "--name", NAME], deployed({ release: { seconds: 1.3, exitCode: 0 } }));
    expect(text.slice(-4)[0]).toBe("  Next steps");
    expect(text.filter((line) => line === "  Next steps")).toHaveLength(1);
    expect(text.some((line) => /Release command/u.test(line))).toBe(false);
  });

  it("run from the project itself, the omega lines carry no --project and no --prefix", async () => {
    here();
    const text = await run(["--project", FIXTURE, "--name", NAME]);
    expect(text.slice(-3)).toEqual([`    printf 'Authorization: Bearer %s\\n' "$(cat /tmp/token)" | curl -H @- ${URL_}/health`,
      "    omega deploy logs --local-docker --name sample", "    omega deploy teardown --local-docker --name sample"]);
  });

  it("a project that is not the working directory is named right after --local-docker, in both omega lines", async () => {
    here();
    const project = other();
    const text = await run(["--project", project, "--name", NAME]);
    expect(text.slice(-2)).toEqual([`    omega deploy logs --local-docker --project ${project} --name sample`, `    omega deploy teardown --local-docker --project ${project} --name sample`]);
  });

  it("a prefix that is not the default is named after --name, and in teardown last", async () => {
    here();
    const text = await run(["--project", FIXTURE, "--name", NAME, "--prefix", "pfx"]);
    expect(text.slice(-2)).toEqual(["    omega deploy logs --local-docker --name sample --prefix pfx", "    omega deploy teardown --local-docker --name sample --prefix pfx"]);
  });

  it("a project and a prefix together keep that order: --project, --name, --prefix", async () => {
    here();
    const project = other();
    const text = await run(["--project", project, "--name", NAME, "--prefix", "pfx"]);
    expect(text.slice(-2)).toEqual([`    omega deploy logs --local-docker --project ${project} --name sample --prefix pfx`, `    omega deploy teardown --local-docker --project ${project} --name sample --prefix pfx`]);
  });

  it("the default prefix is not named", async () => {
    here();
    const text = await run(["--project", other(), "--name", NAME, "--prefix", "omega-deploy"]);
    expect(text.slice(-4).join("\n")).not.toContain("--prefix");
  });

  it("the token file is made absolute and written as one shell word: a plain path as it is, one with a space or a quote single-quoted", async () => {
    const plain = await run(["--project", FIXTURE, "--name", NAME], deployed({ tokenFile: "a/b-token" }));
    expect(plain.slice(-3)[0]).toBe(`    printf 'Authorization: Bearer %s\\n' "$(cat ${path.resolve("a/b-token")})" | curl -H @- ${URL_}/health`);
    const spaced = await run(["--project", FIXTURE, "--name", NAME], deployed({ tokenFile: "/tmp/my dir/token" }));
    expect(spaced.slice(-3)[0]).toBe(`    printf 'Authorization: Bearer %s\\n' "$(cat '/tmp/my dir/token')" | curl -H @- ${URL_}/health`);
    const quoted = await run(["--project", FIXTURE, "--name", NAME], deployed({ tokenFile: "/tmp/it's/token" }));
    expect(quoted.slice(-3)[0]).toBe(`    printf 'Authorization: Bearer %s\\n' "$(cat '/tmp/it'\\''s/token')" | curl -H @- ${URL_}/health`);
  });

  it("the URL in the curl line is the deployed URL, not a guessed port", async () => {
    const text = await run(["--project", FIXTURE, "--name", NAME], deployed({ url: "http://127.0.0.1:50999" }));
    expect(text.slice(-3)[0]).toContain(`)" | curl -H @- http://127.0.0.1:50999/health`);
  });

  it("--json is one JSON value with no next steps, and the deployer's result as it was", async () => {
    local.deploy.mockResolvedValue(deployed({ release: { seconds: 1.3, exitCode: 0 } }));
    const out = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--json"], out.io)).toBe(0);
    expect(out.out.join("\n")).not.toContain("Next steps");
    expect(out.out.join("\n")).not.toContain("omega deploy teardown");
    expect(JSON.parse(out.out.join("\n"))).toMatchObject({ revision: 3, url: URL_, release: { seconds: 1.3, exitCode: 0 } });
  });
});

describe("env set and env unset, with a recorded environment", () => {
  const withEnvironment = (current: number, revisions: Array<[number, string]>) => keep({ current, revisions: revisions.map(([n, status]) =>
    revision(n, status, { environment: { env: { A: "1" }, secrets: ["API_KEY"] } })) });
  const starts = (n: number) => `Settings are part of a revision, so this starts revision ${n}`;
  const run = async (args: string[], expected = 0) => {
    const out = capture();
    expect(await deployCommand(args, out.io)).toBe(expected);
    return lines(out.out);
  };

  it("set says which revision it starts, before the deployer's progress (r1 and r2 recorded: revision 3)", async () => {
    local.env.mockImplementation(async (options: { log?: (line: string) => void }) => { options.log?.("Building the image"); return { ...changed }; });
    const text = await run(envArgs("set", "A=2", "--yes"));
    expect(text.indexOf(starts(3))).toBe(0);
    expect(text.indexOf("  Building the image")).toBeGreaterThan(text.indexOf(starts(3)));
    expect(text.filter((line) => line.includes("Settings are part of a revision"))).toHaveLength(1);
  });

  it("unset says the same, before the deployer's progress", async () => {
    withEnvironment(2, [[1, "replaced"], [2, "live"]]);
    local.env.mockImplementation(async (options: { log?: (line: string) => void }) => { options.log?.("Building the image"); return { ...changed }; });
    const text = await run(envArgs("unset", "A", "--yes"));
    expect(text.indexOf(starts(3))).toBe(0);
    expect(text.indexOf("  Building the image")).toBeGreaterThan(0);
  });

  it("the number follows the highest recorded revision, a failed one included: r5 failed after r2 live starts revision 6", async () => {
    keep({ current: 2, revisions: [revision(1, "replaced"), revision(2, "live"), revision(5, "failed", { failure: "release command exit 3" })] });
    local.env.mockResolvedValue({ ...changed, revision: 6 });
    const text = await run(envArgs("set", "A=2", "--yes"));
    expect(text).toContain(starts(6));
    expect(text.join("\n")).not.toContain(starts(3));
  });

  it("the line comes before any result line, and is printed before the deployer is called", async () => {
    const seen: string[][] = [];
    const out = capture();
    local.env.mockImplementation(async () => { seen.push([...out.out]); return { ...changed }; });
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), out.io)).toBe(0);
    expect(seen[0]).toEqual([starts(3)]);
  });

  // Round 10 (S4): the result is one line naming what changed (names only), then the change's direct inverse as the To undo line.
  it("the result is one line naming what changed, then the To undo line", async () => {
    withEnvironment(2, [[1, "replaced"], [2, "live"]]);
    local.env.mockResolvedValue({ ...changed });
    const out = capture();
    const io = { ...out.io, env: { API_KEY: "made-up-value" } };
    expect(await deployCommand(envArgs("set", "A=2", "--secret", "API_KEY", "--yes"), io), out.err.join("\n")).toBe(0);
    const text = lines(out.out);
    expect(text[1]).toBe("Revision 3 of sample is live; A changed; API_KEY given again.");
    expect(text[2]).toBe(`To undo: omega deploy env set --local-docker --project ${root} --name ${NAME} A=1 --yes`);
    expect(text.join("\n")).not.toContain("  URL       ");
  });

  it("an unset's result line names the removed setting, and its undo sets the previous value again", async () => {
    withEnvironment(2, [[1, "replaced"], [2, "live"]]);
    local.env.mockResolvedValue({ ...changed, url: "http://127.0.0.1:50999" });
    const text = await run(envArgs("unset", "A", "--yes"));
    expect(text.slice(1, 3)).toEqual(["Revision 3 of sample is live; A removed.", `To undo: omega deploy env set --local-docker --project ${root} --name ${NAME} A=1 --yes`]);
  });

  it("--json prints neither the revision line nor the URL line, and the JSON is as it was", async () => {
    local.env.mockResolvedValue({ ...changed });
    const text = await run(envArgs("set", "A=2", "--yes", "--json"));
    expect(text.join("\n")).not.toContain("Settings are part of a revision");
    expect(text.join("\n")).not.toContain("  URL       ");
    expect(JSON.parse(text.join("\n"))).toEqual({ deployment: { name: NAME, revision: 3, url: URL_ }, env: { from: 2, revision: 3, set: ["A"], unset: [], secrets: [] }, secretsFromEnvironment: [] });
  });

  it("an unset of a name that is not set changes nothing: no new revision starts, and the line is not printed", async () => {
    withEnvironment(2, [[1, "replaced"], [2, "live"]]);
    const text = await run(envArgs("unset", "MISSING", "--yes"));
    expect(text).toEqual(["MISSING is not set on sample; nothing changed."]);
    expect(local.env).not.toHaveBeenCalled();
  });

  it("an unset of one name that is set and one that is not still starts a revision, and says so", async () => {
    withEnvironment(2, [[1, "replaced"], [2, "live"]]);
    local.env.mockResolvedValue({ ...changed });
    const text = await run(envArgs("unset", "A", "MISSING", "--yes"));
    expect(text).toContain(starts(3));
    expect(text).toContain("Revision 3 of sample is live; A removed.");
    expect(text.indexOf(starts(3))).toBe(0); // before the note about the name that is not set
    expect(text[1]).toMatch(/MISSING is not set on/u);
  });
});
