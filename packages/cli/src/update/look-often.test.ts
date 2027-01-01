// Omega looks for a new version at each start and hourly in an open chat. What must hold when it looks that often: one
// background process waits for each install, and it installs what is right when the wait is over, hours later.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { looksAreOff } from "./auto-update.js";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import {
  type PackageManagerInstall,
  type PackageManagerSeams,
  runPackageManagerUpdate,
  waitForOthers,
} from "./package-manager-update.js";
import { startVersionOf } from "./ready-copy.js";
import {
  installKeyOf,
  persistUpdateCheckState,
  readUpdateCheckState,
  START_LOOK_MS,
  stateFor,
  type UpdateCheckState,
} from "./start-notice.js";
import {
  type InstallMethod,
  maybeShowUpdateNotice,
  sayLooksAreOff,
  startUpdateCheck,
} from "./update-command.js";

const HOUR = 60 * 60 * 1000;
/** The package folder belongs to another account: the update waits for the last window and takes npm's place. */
const NOT_BESIDE: PackageManagerSeams = { writable: (dir) => path.basename(dir) !== "omega" };
const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function install(newest = "1.4.0", account?: NodeJS.ProcessEnv) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-look-")));
  roots.push(root);
  const prefix = path.join(root, "prefix");
  writeNpmInstall(prefix, "1.0.1");
  const method = {
    kind: "npm-registry",
    packageName: "@future-agi/omega",
    version: "1.0.1",
    prefix,
  } as const satisfies PackageManagerInstall;
  const env: NodeJS.ProcessEnv = account ?? {
    OMEGA_HOME: path.join(root, "home"),
    PATH: process.env["PATH"],
  };
  const npm = {
    newest: newest as string | undefined,
    served: true as boolean | "ask it",
    status: 0,
    runs: 0,
    gives: undefined as string | undefined,
  };
  const look = async (seams: PackageManagerSeams = {}): Promise<UpdateCheckState | undefined> => {
    const args = ["--check", "--background"];
    let text = "";
    const io = { env, stdout: { write: (value: string) => ((text += value), true) } };
    const code = await runPackageManagerUpdate({
      args,
      io,
      env,
      method,
      seams: {
        fetchLatestVersion: async () => npm.newest,
        ...(npm.served === "ask it" ? {} : { isServed: async () => npm.served === true, isTakenBack: async () => false }),
        publishedSize: async () => undefined,
        waitForLauncherExit: async () => true,
        waitForOthers: async () => undefined,
        otherInstallProcesses: () => [],
        platform: "linux",
        runStep: (step) => {
          npm.runs += 1;
          if (step.tool === "npm") writeNpmInstall(step.prefix, npm.gives ?? npm.newest ?? "1.0.1");
          return { status: npm.status };
        },
        ...seams,
      },
    });
    expect([code, text]).toEqual([0, ""]); // a background run says nothing
    return readUpdateCheckState(env);
  };
  const log = (): string => {
    const file = path.join(env["OMEGA_HOME"]!, "auto-update.log");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  return { prefix, method, env, npm, look, log };
}

it.each<[InstallMethod["kind"], InstallMethod, number]>([
  ["npm-registry", { kind: "npm-registry", packageName: "@future-agi/omega", prefix: "/opt/n" }, 1],
  [
    "homebrew",
    { kind: "homebrew", formula: "future-agi/tap/omega", version: "1.0.1", prefix: "/opt/b" },
    1,
  ],
  ["git-checkout", { kind: "git-checkout", root: "/src/omega" }, 0],
])("a start looks again after five minutes: %s", (_kind, method, looks) => {
  const { env } = install();
  const starts = (lastCheck: number): number => {
    persistUpdateCheckState({ lastCheck }, env);
    const spawned = vi.fn(() => ({ unref: () => undefined }));
    startUpdateCheck(tmpdir(), env, {
      spawn: spawned,
      interactive: true,
      detectMethod: () => method,
    });
    return spawned.mock.calls.length;
  };
  expect(starts(Date.now() - 1_000)).toBe(0);
  expect(starts(Date.now() - START_LOOK_MS)).toBe(looks);
  expect(starts(Date.now() - 23 * HOUR)).toBe(looks);
  expect(starts(Date.now() - 24 * HOUR)).toBe(1);
  expect(starts(Date.now() + 999 * HOUR)).toBe(1); // the clock was wrong when it looked
});

it("says once that it does not look while usage data is off, and what lets it", () => {
  const { env } = install();
  const home = env["OMEGA_HOME"]!;
  let text = "";
  const io = { env, stdout: { write: (value: string) => ((text += value), true) } };
  const start = (kind: "npm-registry" | "git-checkout", more: NodeJS.ProcessEnv = {}): string => {
    text = "";
    const detectMethod = (): InstallMethod =>
      kind === "npm-registry"
        ? { kind, packageName: "@future-agi/omega" }
        : { kind, root: "/src/omega" };
    sayLooksAreOff(io, { ...env, ...more }, { interactive: true, detectMethod });
    return text;
  };
  mkdirSync(home);
  writeFileSync(path.join(home, "config.json"), '{"telemetry":false}');
  expect(looksAreOff(env)).toBe(true);
  // Nobody is told who has said no to updates, whose copy is a checkout, or who does not read it.
  expect(start("git-checkout") + start("npm-registry", { OMEGA_NO_AUTO_UPDATE: "1" })).toBe("");
  expect(start("npm-registry", { CI: "1" })).toBe("");
  expect(start("npm-registry")).toBe(
    `Omega does not look for new versions, because usage data is off ("telemetry": false). To let it: set "autoUpdate": true in ${home}/config.json.\n`,
  );
  expect(start("npm-registry")).toBe("");
  persistUpdateCheckState({ lastCheck: 1, latestVersion: "1.4.0" }, env); // `omega update` writes what it found
  expect(start("npm-registry")).toBe("");
  writeFileSync(path.join(home, "config.json"), '{"telemetry":false,"autoUpdate":true}');
  expect(looksAreOff(env)).toBe(false);
});

it("installs nothing when usage data was turned off while the update waited", async () => {
  const { env, npm, look } = install();
  const turnOff = async (): Promise<boolean> => {
    writeFileSync(path.join(env["OMEGA_HOME"]!, "config.json"), '{"telemetry":false}');
    return true;
  };
  await look({ ...NOT_BESIDE, waitForLauncherExit: turnOff });
  expect(npm.runs).toBe(0);
});

it("two installs of one account, as nvm makes them, each look for themselves", async () => {
  const { env, method, npm, look } = install();
  const other = { ...method, prefix: "/opt/node-24" };
  const spawned = vi.fn(() => ({ unref: () => undefined }));
  const open = (one: InstallMethod): number => {
    startUpdateCheck(tmpdir(), env, {
      spawn: spawned,
      interactive: true,
      detectMethod: () => one,
    });
    return spawned.mock.calls.length;
  };
  expect([open(method), open(method), open(other), open(other)]).toEqual([1, 1, 2, 2]);
  // This one cannot install the version. That does not hold the other one back.
  npm.status = 1;
  await look();
  const known = readUpdateCheckState(env);
  expect(known?.failedAt).toBeGreaterThan(0);
  expect(known?.lookedFor).toBe(installKeyOf(method));
  expect(stateFor(known, installKeyOf(method))).toEqual(known);
  const seen = stateFor(known, installKeyOf(other));
  expect(seen).toMatchObject({ latestVersion: "1.4.0" });
  expect([seen?.failedAt, seen?.lastCheck, seen?.updateAvailable]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  expect(open(other)).toBe(3);
  expect(readUpdateCheckState(env)?.failedAt).toBeUndefined();
  // The line about an update is said by the install that has it.
  npm.status = 0;
  await look();
  const starts = (one: InstallMethod): string => {
    let text = "";
    const io = { env, stdout: { write: (value: string) => ((text += value), true) } };
    maybeShowUpdateNotice(io, tmpdir(), env, { detectMethod: () => one, laterMs: 9 * HOUR });
    return text;
  };
  expect(starts(other)).toBe("");
  expect(starts(method)).toContain("omega updated itself 1.0.1 → 1.4.0");
});

it("two installs of one account that look in the same second both get the version", async () => {
  const first = install();
  const second = install("1.4.0", first.env);
  await Promise.all([first.look(), second.look()]);
  const versions = [first, second].map(({ prefix }) => startVersionOf(prefix, "@future-agi/omega"));
  expect(versions).toEqual(["1.4.0", "1.4.0"]);
  expect([first.npm.runs, second.npm.runs]).toEqual([1, 1]);
}, 20_000);

it("windows that open together ask npm once", () => {
  const { env } = install();
  const spawned = vi.fn(() => ({ unref: () => undefined }));
  const open = (method: InstallMethod): void =>
    startUpdateCheck(tmpdir(), env, {
      spawn: spawned,
      interactive: true,
      detectMethod: () => method,
    });
  persistUpdateCheckState({ lastCheck: Date.now() - 48 * HOUR, skippedVersion: "1.3.0" }, env);
  for (let window = 0; window < 6; window += 1)
    open({ kind: "npm-registry", packageName: "@future-agi/omega", prefix: "/opt/n" });
  expect(spawned).toHaveBeenCalledTimes(1);
  expect(readUpdateCheckState(env)?.skippedVersion).toBe("1.3.0"); // what was known stays
});

it("looks from Omega's own folder, so the folder of the chat can be renamed or deleted while it waits", () => {
  const { env, prefix } = install();
  const starts: { cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const look = (of: NodeJS.ProcessEnv, method: InstallMethod): string | undefined => {
    persistUpdateCheckState({ lastCheck: 1 }, of);
    startUpdateCheck("/a/project", of, {
      spawn: (_command, _args, options) => (starts.push(options), { unref: () => undefined }),
      interactive: true,
      detectMethod: () => method,
    });
    return starts.at(-1)?.cwd;
  };
  const npm = { kind: "npm-registry", packageName: "@future-agi/omega" } as const;
  expect(look(env, npm)).toBe(env["OMEGA_HOME"]);
  // A folder that cannot be made, because a file is in the way.
  expect(look({ OMEGA_HOME: path.join(prefix, "bin", "omega", "home") }, npm)).toBe(homedir());
  const relative = path.relative(process.cwd(), env["OMEGA_HOME"]!);
  expect(look({ OMEGA_HOME: relative }, npm)).toBe(env["OMEGA_HOME"]);
  expect(starts.at(-1)?.env["OMEGA_HOME"]).toBe(env["OMEGA_HOME"]);
  // git needs the folder that the person is in.
  expect(look(env, { kind: "git-checkout", root: "/src/omega" })).toBe("/a/project");
});

it("starts the look when the screen is up, not while it is being built", async () => {
  const { env } = install();
  vi.useFakeTimers();
  const spawned = vi.fn(() => ({ unref: () => undefined }));
  const io = { env, stdout: { write: () => true } };
  maybeShowUpdateNotice(io, tmpdir(), env, {
    spawn: spawned,
    interactive: true,
    detectMethod: () => ({ kind: "npm-registry", packageName: "@future-agi/omega" }),
    laterMs: 2_000,
  });
  vi.advanceTimersByTime(1_999);
  expect(spawned).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(spawned).toHaveBeenCalledTimes(1);
});

it("one background process waits for an install, however many windows started one", async () => {
  const { npm, look } = install();
  let close = (): void => undefined;
  const closed = new Promise<boolean>((resolve) => (close = () => resolve(true)));
  const wait = { ...NOT_BESIDE, waitForLauncherExit: () => closed };
  const first = look(wait);
  await vi.waitFor(async () => expect((await look(NOT_BESIDE))?.updateAvailable).toBe(true));
  await look(NOT_BESIDE);
  expect(npm.runs).toBe(0); // the later ones have ended, and have not installed under the open window
  close();
  expect(await first).toMatchObject({ autoUpdatedFrom: "1.0.1", autoUpdatedTo: "1.4.0" });
  expect(npm.runs).toBe(1);
});

it("waits until every Omega of the install has ended, and for no other program", async () => {
  const { prefix, method } = install();
  const program = path.join(prefix, "lib/node_modules/@future-agi/omega/open.cjs");
  writeFileSync(program, "console.log('open'); setInterval(() => {}, 1000);");
  const child = spawn(process.execPath, [program], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await once(child.stdout, "data");
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  let isOver = false;
  const wait = waitForOthers(method, Date.now() + 12 * HOUR, () => true).then(
    () => (isOver = true),
  );
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(isOver).toBe(false);
  // Another update took over, or twelve hours went by: it stops, although the window is open.
  await waitForOthers(method, Date.now() + HOUR, () => false);
  await waitForOthers(method, Date.now(), () => true);
  child.kill("SIGKILL");
  await once(child, "exit");
  await vi.advanceTimersByTimeAsync(10_000);
  await wait;
  expect(isOver).toBe(true);
});

it("tries a version that could not be installed again at the next hourly look, and a newer one at once", async () => {
  const { env, npm, look, log } = install();
  npm.status = 1;
  await look();
  await look();
  expect(npm.runs).toBe(1);
  expect(log()).toContain("omega 1.0.1 was not updated to 1.4.0: npm failed (exit 1).");
  npm.newest = "1.4.1";
  await look();
  await look();
  expect(npm.runs).toBe(2);
  npm.status = 0;
  const state = readUpdateCheckState(env)!;
  expect(state.failedAt).toBeGreaterThan(0);
  // Every start looks too: windows opened one after the other must not run npm each time.
  persistUpdateCheckState({ ...state, failedAt: state.failedAt! - HOUR / 2 }, env);
  await look();
  expect(npm.runs).toBe(2);
  persistUpdateCheckState({ ...state, failedAt: state.failedAt! - HOUR }, env);
  expect(await look()).toMatchObject({ autoUpdatedTo: "1.4.1" });
  expect(readUpdateCheckState(env)?.failedAt).toBeUndefined();
});

it("tries a version that npm fills without an optional package again a day later", async () => {
  const { env, npm, look } = install();
  npm.status = 1;
  await look();
  const state = { ...readUpdateCheckState(env)!, missingPackage: "playwright" };
  npm.status = 0;
  persistUpdateCheckState({ ...state, failedAt: state.failedAt! - 23 * HOUR }, env);
  await look();
  expect(npm.runs).toBe(1);
  persistUpdateCheckState({ ...state, failedAt: state.failedAt! - 24 * HOUR }, env);
  expect(await look()).toMatchObject({ autoUpdatedTo: "1.4.0" });
});

it("does not fetch the installed version again at every start when npm's own registry has no newer one", async () => {
  const { npm, look } = install();
  npm.gives = "1.0.1";
  expect(await look()).toMatchObject({ latestVersion: "1.4.0", updateAvailable: true });
  await look();
  expect(npm.runs).toBe(1);
  npm.newest = "1.4.1";
  npm.gives = undefined;
  expect(await look()).toMatchObject({ autoUpdatedTo: "1.4.1" });
});

it("a window that opened while npm ran is no failure: the next look tries again", async () => {
  const { npm, look } = install();
  await look({ ...NOT_BESIDE, otherInstallProcesses: () => (npm.runs === 0 ? [] : [4242]) });
  expect(npm.runs).toBe(1);
  expect(await look()).toMatchObject({ autoUpdatedTo: "1.4.0" });
});

it("says nothing about a version that npm names and does not hand out yet, and asks again", async () => {
  const { prefix, env, npm, look, log } = install();
  npm.served = false;
  const state = await look();
  expect(state?.updateAvailable).toBeUndefined();
  expect(Date.now() - state!.lastCheck!).toBeLessThan(60_000);
  expect([npm.runs, log()]).toEqual([0, ""]);
  expect(readdirSync(path.join(prefix, "lib/node_modules/@future-agi"))).toEqual(["omega"]);
  npm.served = true;
  expect(await look()).toMatchObject({ autoUpdatedTo: "1.4.0" });
  expect(readUpdateCheckState(env)?.updateAvailable).toBe(false);
});

it("asks npm for that file without loading it", async () => {
  const { npm, look } = install();
  npm.served = "ask it";
  const asked: string[] = [];
  let status = 200;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    asked.push(`${init?.method} ${url}`);
    return new Response(null, { status });
  });
  for (status of [404, 410, 502])
    expect((await look())?.updateAvailable, String(status)).toBeUndefined();
  expect([...new Set(asked)]).toEqual([
    "HEAD https://registry.npmjs.org/@future-agi/omega/-/omega-1.4.0.tgz",
  ]);
  expect(npm.runs).toBe(0);
  status = 405; // a proxy that lets no HEAD through must not keep every new version away
  expect(await look()).toMatchObject({ autoUpdatedTo: "1.4.0" });
});

it.each<[string, (now: ReturnType<typeof install>) => void, string]>([
  ["the version was withdrawn", ({ npm }) => (npm.newest = "1.0.1"), ""],
  [
    "the person went back from a version that came out later",
    ({ env, npm }) => {
      npm.newest = "1.4.1";
      persistUpdateCheckState({ skippedVersion: "1.4.1", installedBy: "npm" }, env);
    },
    "",
  ],
  [
    "a later version has no file yet",
    ({ npm }) => ((npm.newest = "1.4.1"), (npm.served = false)),
    "npm did not answer",
  ],
  ["the network is gone", ({ npm }) => (npm.newest = undefined), "npm did not answer"],
])("installs nothing when the wait is over and %s", async (_why, change, why) => {
  const made = install();
  const { npm, look, log } = made;
  await look({ ...NOT_BESIDE, waitForLauncherExit: async () => (change(made), true) });
  expect(npm.runs).toBe(0);
  expect(log()).toContain(why);
  expect(readUpdateCheckState(made.env)?.failedAt).toBeUndefined();
});
