import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ReleaseCommandFailed, type LocalDockerDeployOptions } from "@omega/agent-server";
import { afterEach, expect, it, vi } from "vitest";
import { ACTIONS, deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import type { WatchLocalDeployOptions } from "./deploy-watch.js";

const deploy = vi.hoisted(() => vi.fn());
vi.mock("@omega/agent-server", async (importActual) => ({
  ...await importActual<typeof import("@omega/agent-server")>(), deployLocalDocker: deploy
}));
vi.mock("./deploy-watch.js", () => ({ watchLocalDeploy: async ({ deploy }: WatchLocalDeployOptions) => {
  for (const _ of [1, 2]) if (!(await deploy()).ok) return 1;
  return 0;
} }));

const fixture = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const local = ["--local-docker"];
const scope = "--keep-images is for omega deploy --local-docker (a deploy that builds the project); remove it here.";
const row = "distinct images kept for rollback (2 to 100; default 5); this deploy only";
const name = "ux", image = (n: number) => `omega-deploy-${name}:r${n}`;
const warning = "Warning: when revision 19 goes live, the images of r10 and r11 are removed (the 7 most recent distinct images are kept), so they stop being rollback targets. To keep them, add --keep-images 9.";
let temporary: string | undefined;

afterEach(() => {
  if (temporary !== undefined) rmSync(temporary, { recursive: true, force: true });
  temporary = undefined;
  deploy.mockReset();
});

async function run(args: readonly string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { print: (line) => out.push(line), printError: (line) => err.push(line), env: {} });
  return { code, out, err };
}

it("parses both flag spellings and accepts the endpoints for deploy and watch", () => {
  expect(parseDeployArgs([...local, "--keep-images", "2"], process.cwd(), {}).keepImages).toBe(2);
  expect(parseDeployArgs([...local, "--watch", "--keep-images=100"], process.cwd(), {}).keepImages).toBe(100);
});

it("rejects invalid or missing counts with exit 2", async () => {
  for (const value of ["x", "", "1", "101", "2.5", "1e1", "+7", " 5", "--bad"]) {
    const message = `--keep-images must be a whole number from 2 to 100, got ${JSON.stringify(value)}`;
    expect(await run([...local, `--keep-images=${value}`])).toEqual({ code: 2, out: [], err: [message] });
  }
  expect(await run([...local, "--keep-images", "x"])).toEqual({ code: 2, out: [], err: ["--keep-images must be a whole number from 2 to 100, got \"x\""] });
  expect(await run([...local, "--keep-images"])).toEqual({ code: 2, out: [], err: ["--keep-images requires a value"] });
});

it("refuses the flag outside project-building local deploys with exit 2", async () => {
  const otherVerbs = ["target", "import", "build", "dockerfile", "cron", "frameworks", "threads", "runs", "github", "previews", "domains", "alerts", "run-limits"];
  const disallowed = [
    [], ["--control-plane=https://control.example"], ["--target", "absent"], [...local, "--target=absent"],
    [...local, "--image-uri", `registry.example/omega@sha256:${"a".repeat(64)}`],
    ...[...ACTIONS, ...otherVerbs].map((verb) => [verb, ...local])
  ];
  for (const args of disallowed) {
    const withFlag = [...args, "--keep-images", "7"];
    expect(() => parseDeployArgs(withFlag, process.cwd(), {})).toThrow(scope);
    expect(await run(withFlag), args.join(" ")).toEqual({ code: 2, out: [], err: [scope] });
  }
  expect(deploy).not.toHaveBeenCalled();
});

it("describes retention in local and full help within the local width limit", async () => {
  const help = await run([...local, "--help"]);
  expect(help.code).toBe(0);
  const line = help.out.join("\n").split("\n").find((item) => item.trimStart().startsWith("--keep-images <n>"));
  expect(line?.trim().replace(/ {2,}/gu, " ")).toBe(`--keep-images <n> ${row}`);
  expect(line!.length).toBeLessThanOrEqual(100);
  expect(deployHelp()).toMatch(new RegExp(`--keep-images <n> +--local-docker project deploy: ${row.replace(/[()]/gu, "\\$&")}`));
});

function deployFixture(removed: number[], keepImages: number) {
  temporary = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r12-retention-")));
  const project = path.join(temporary, "project");
  cpSync(fixture, project, { recursive: true });
  const directory = path.join(project, ".omega", "deploy", "local", name);
  mkdirSync(directory, { recursive: true });
  const entry = (revision: number, status: "live" | "replaced", imageRemoved = false) => ({ revision, status,
    image: image(revision), container: `omega-deploy-${name}-r${revision}`, createdAt: "2026-11-26T00:00:00.000Z", ...(imageRemoved ? { imageRemoved: true } : {}) });
  const volume = `omega-deploy-${name}-data`, port = 18699;
  const writeRecord = (current: number, revisions: ReturnType<typeof entry>[]) => writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({
    schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port, volume, studio: false, current, revisions
  }));
  writeRecord(18, [entry(10, "replaced"), entry(11, "replaced"), entry(18, "live")]);
  deploy.mockImplementation(async (options: LocalDockerDeployOptions) => {
    options.log?.(warning);
    options.log?.(`Building ${image(19)} FROM omega-serve-runtime:local`);
    writeRecord(19, [entry(10, "replaced", removed.includes(10)), entry(11, "replaced", removed.includes(11)), entry(18, "replaced"), entry(19, "live")]);
    const one = removed.length === 1;
    options.log?.(`${one ? "r10" : "r10 and r11"} cannot be rolled back to (${one ? "its image was" : "their images were"} removed; the ${keepImages} most recent distinct images are kept)`);
    return { name, revision: 19, previousRevision: 18, url: `http://127.0.0.1:${port}`, port, tokenFile: path.join(directory, "token"), studioUrl: null,
      container: `omega-deploy-${name}-r19`, image: image(19), volume, entries: [], bundle: { files: 1, sha256: "0".repeat(64), excluded: [] } };
  });
  return [...local, "--project", project, "--name", name];
}

it("passes the warning through before the build and summarizes plural removal with the chosen count", async () => {
  const args = deployFixture([10, 11], 7);
  const { code, out, err } = await run([...args, "--keep-images", "7"]);
  expect(code).toBe(0);
  expect(err).toEqual([]);
  expect(deploy.mock.calls[0]?.[0]).toMatchObject({ keepImages: 7 });
  expect(out.filter((line) => line.includes(warning))).toEqual([`  ${warning}`]);
  expect(out.indexOf(`  ${warning}`)).toBeLessThan(out.findIndex((line) => line.startsWith(`  Building ${image(19)} `)));
  expect(out.filter((line) => line.includes("cannot be rolled back to"))).toEqual([
    "  Removed the images of r10, r11 (the 7 most recent distinct images are kept); they cannot be rolled back to."
  ]);
});

it("uses the default count in a singular removal summary", async () => {
  const args = deployFixture([10], 5);
  const { code, out } = await run(args);
  expect(code).toBe(0);
  expect(out.filter((line) => line.includes("cannot be rolled back to"))).toEqual([
    "  Removed the image of r10 (the 5 most recent distinct images are kept); it cannot be rolled back to."
  ]);
});

it("JSON suppresses the preflight warning and removal summary", async () => {
  const args = deployFixture([10, 11], 7);
  const { code, out, err } = await run([...args, "--keep-images=7", "--json"]);
  expect(code).toBe(0);
  expect(err).toEqual([]);
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0]!)).toMatchObject({ revision: 19 });
  expect(deploy.mock.calls[0]?.[0]).toMatchObject({ keepImages: 7 });
});

it("watch passes the invocation's count through to each rebuild", async () => {
  const args = deployFixture([10, 11], 7);
  const { code, out, err } = await run([...args, "--watch", "--keep-images=7"]);
  expect(code).toBe(0);
  expect(err).toEqual([]);
  expect(deploy.mock.calls.map(([options]) => options.keepImages)).toEqual([7, 7]);
  expect(out.filter((line) => line.includes(warning))).toHaveLength(2);
});

it("carries the retention limit into a release retry command", async () => {
  const args = deployFixture([], 7), command = "echo retry me; exit 3";
  deploy.mockRejectedValue(new ReleaseCommandFailed("Release command failed (exit 3) for revision 19; revision 18 keeps serving.",
    { name, revision: 19, image: image(19), exitCode: 3, timeoutS: 300, output: [], command }));
  const { code, err } = await run([...args, "--keep-images=7", "--release-command", command]);
  expect(code).toBe(1);
  expect(err.find((line) => line.trimStart().startsWith("omega deploy --local-docker")))
    .toContain(" --keep-images 7 --release-command ");
});
