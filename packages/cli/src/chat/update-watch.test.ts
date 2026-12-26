import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  persistUpdateCheckState,
  readUpdateCheckState,
  type UpdateCheckState,
} from "../update/start-notice.js";
import { type InstallMethod, startUpdateCheck } from "../update/update-command.js";
import {
  availableLine,
  createUpdateWatch,
  installedVersion,
  type UpdateWatchInput,
} from "./update-watch.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HOUR = 60 * 60 * 1000;
const START = 1_800_000_000_000;
const NPM = {
  kind: "npm-registry",
  packageName: "@future-agi/omega",
  version: "1.11.0",
  prefix: "/opt/n",
} as const;
const BREW = {
  kind: "homebrew",
  formula: "future-agi/tap/omega",
  version: "1.11.0",
  prefix: "/opt/homebrew",
} as const;
const FOUND: UpdateCheckState = {
  lastCheck: START,
  latestVersion: "1.12.0",
  updateAvailable: true,
  installedBy: "npm",
};

function chat(state: UpdateCheckState | undefined, input: Partial<UpdateWatchInput> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-watch-"));
  roots.push(root);
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: root, ...input.env };
  if (state !== undefined) persistUpdateCheckState(state, env);
  let at = START;
  let checks = 0;
  const watch = createUpdateWatch({
    cwd: root,
    running: "1.11.0",
    method: NPM,
    platform: "linux",
    now: () => at,
    startCheck: () => (checks += 1),
    writable: () => true,
    ...input,
    env,
  });
  return {
    env,
    poll: () => watch.poll()?.("chat-7"),
    after: (ms: number) => (at += ms),
    checks: () => checks,
  };
}

describe("the line about a newer version", () => {
  it.each<[string, InstallMethod, NodeJS.Platform, string]>([
    [
      "npm",
      NPM,
      "linux",
      "close your Omega windows, run omega update, then open this chat again with: omega chat --session chat-7",
    ],
    [
      "npm on Windows",
      { ...NPM, prefix: "C:\\npm" },
      "win32",
      "close all Omega windows, run npm.cmd i -g --prefix C:\\npm @future-agi/omega@latest, then open this chat again with: omega chat --session chat-7",
    ],
    [
      "npm in a project",
      { kind: "npm-registry", packageName: "@future-agi/omega" },
      "darwin",
      "close this chat, run npm install @future-agi/omega@latest in that project, then open this chat again with: npx omega chat --session chat-7",
    ],
    [
      "Homebrew",
      BREW,
      "darwin",
      "close this chat, run omega update (it runs brew upgrade future-agi/tap/omega), then open this chat again with: omega chat --session chat-7",
    ],
    [
      "install.sh",
      { kind: "npm-bundle", version: "1.11.0" },
      "linux",
      "close this chat, run omega update --yes, then open this chat again with: omega chat --session chat-7",
    ],
  ])("names the way for %s", (_name, method, platform, way) => {
    const line = availableLine(method, "1.12.0", platform, () => true);
    expect(line?.("chat-7")).toBe(`Omega 1.12.0 is available. To use it: ${way}`);
  });

  it("asks the owner of an npm folder that this account cannot write", () => {
    expect(availableLine(NPM, "1.12.0", "linux", () => false)?.("chat-7")).toBe(
      "Omega 1.12.0 is available. You cannot write to /opt/n/lib/node_modules, so ask its owner to run: npm i -g --prefix /opt/n @future-agi/omega@latest",
    );
  });

  it("finds out on Windows by making a folder there, and leaves nothing behind", (test) => {
    if (process.getuid?.() === 0) test.skip(); // root writes everywhere
    const prefix = mkdtempSync(path.join(os.tmpdir(), "omega-watch-npm-"));
    roots.push(prefix);
    const folder = path.join(prefix, "node_modules");
    mkdirSync(folder);
    const line = () =>
      createUpdateWatch({
        cwd: prefix,
        env: chat(FOUND).env,
        running: "1.11.0",
        method: { ...NPM, prefix },
        platform: "win32",
      }).poll()?.("chat-7");
    expect(line()).toContain("close all Omega windows, run npm.cmd i -g --prefix");
    expect(readdirSync(folder)).toEqual([]);
    chmodSync(folder, 0o555);
    expect(line()).toContain(
      `You cannot write to ${folder}, so ask its owner to run: npm.cmd i -g`,
    );
    chmodSync(folder, 0o755);
  });

  it("promises no saved chat where nothing is saved, and quotes an unusual name", () => {
    const line = availableLine(NPM, "1.12.0", "linux", () => true);
    expect(line?.(undefined)).toMatch(/run omega update, then start omega again$/u);
    expect(line?.("my chat")).toMatch(/omega chat --session 'my chat'$/u);
  });

  it.each<InstallMethod>([{ kind: "git-checkout", root: "/src" }, { kind: "unknown" }])(
    "has none for $kind",
    (method) => {
      expect(availableLine(method, "1.12.0", "linux", () => true)).toBeUndefined();
    },
  );
});

describe("an open chat", () => {
  it("says each version once, one a day at most, and not the one the launch named", () => {
    for (const announced of [undefined, "1.12.0"]) {
      const open = chat(FOUND, { announced });
      if (announced === undefined) expect(open.poll()).toContain("Omega 1.12.0 is available.");
      expect(open.poll()).toBeUndefined();
      persistUpdateCheckState({ ...FOUND, latestVersion: "1.13.0" }, open.env);
      expect(open.poll()).toBeUndefined();
      open.after(23 * HOUR);
      persistUpdateCheckState({ ...FOUND, latestVersion: "1.13.1" }, open.env);
      expect(open.poll()).toBeUndefined();
      open.after(HOUR);
      expect(open.poll()).toContain("Omega 1.13.1 is available.");
      open.after(48 * HOUR);
      expect(open.poll()).toBeUndefined();
    }
  });

  it.each<[string, UpdateCheckState | undefined, Partial<UpdateWatchInput>]>([
    ["nothing was found yet", undefined, {}],
    ["it is up to date", { ...FOUND, latestVersion: "1.11.0" }, {}],
    ["it was installed in the meantime", { ...FOUND, updateAvailable: false }, {}],
    ["the person went back from that version", { ...FOUND, skippedVersion: "1.12.0" }, {}],
    ["another kind of install found it", FOUND, { method: BREW }],
    ["it is offline", FOUND, { env: { OMEGA_OFFLINE: "1" } }],
    ["update checks are off", FOUND, { env: { OMEGA_NO_UPDATE_CHECK: "1" } }],
    ["automatic updates are off", FOUND, { env: { OMEGA_NO_AUTO_UPDATE: "1" } }],
  ])("says nothing when %s", (_why, state, input) => {
    expect(chat(state, input).poll()).toBeUndefined();
  });

  it("follows a person who turns updates off while it is open", () => {
    const open = chat({ ...FOUND, latestVersion: "1.11.0" });
    expect(open.poll()).toBeUndefined();
    mkdirSync(open.env["OMEGA_HOME"]!, { recursive: true });
    writeFileSync(path.join(open.env["OMEGA_HOME"]!, "config.json"), '{"autoUpdate":false}');
    persistUpdateCheckState(FOUND, open.env);
    open.after(48 * HOUR);
    expect(open.poll()).toBeUndefined();
    expect(open.checks()).toBe(0);
  });

  it.each([NPM, BREW])("has the check run once an hour, and one of several windows asks: $kind", (method) => {
    const open = chat({ ...FOUND, latestVersion: "1.11.0" }, { method });
    open.after(HOUR - 1);
    open.poll();
    expect(open.checks()).toBe(0);
    open.after(1);
    open.poll();
    open.poll();
    expect(open.checks()).toBe(1);
    // A second window reads that the hour is taken.
    expect(readUpdateCheckState(open.env)?.lastCheck).toBe(START + HOUR);
    open.after(HOUR);
    open.poll();
    expect(open.checks()).toBe(2);
  });

  it("leaves the first hour to the check that its launch started", () => {
    const open = chat(undefined);
    open.after(HOUR - 1);
    open.poll();
    expect(open.checks()).toBe(0);
    open.after(1);
    open.poll();
    expect(open.checks()).toBe(1);
  });

  it.each([
    ["its folder is gone", "deleted", undefined, "ENOENT"],
    ["its Node is gone", "", "no-node", "ENOENT"],
    ["it may not run its Node", "", "node", "EACCES"],
  ])("stays open when %s and the check cannot start", async (_why, folder, node, code) => {
    const { env } = chat(undefined);
    const root = env["OMEGA_HOME"]!;
    writeFileSync(path.join(root, "node"), "", { mode: 0o600 });
    let child: ChildProcess | undefined;
    startUpdateCheck(path.join(root, folder), env, {
      interactive: true,
      // Only a checkout's check runs in the folder of the chat.
      detectMethod: () => (folder === "" ? NPM : { kind: "git-checkout", root }),
      spawn: (command, args, options) =>
        (child = spawn(node === undefined ? command : path.join(root, node), [...args], {
          ...options,
          stdio: "ignore",
        })),
    });
    // Node ends a process whose child reports an error that nobody listens for.
    expect(child?.listenerCount("error")).toBe(1);
    const [error] = await once(child!, "error");
    expect(error).toMatchObject({ code });
  });

  it("starts no updater for an install.sh copy, which would wait for this window", () => {
    const open = chat(undefined, { method: { kind: "npm-bundle", version: "1.11.0" } });
    open.after(48 * HOUR);
    open.poll();
    expect(open.checks()).toBe(0);
  });
});

describe("a version that was installed under the open chat", () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-installed-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const method = { kind: "npm-registry", packageName: "@future-agi/omega", prefix: root } as const;
  const SAYS = "Omega 1.12.3 is installed. /restart uses it, this chat goes on.";

  it("is said once for each version, also where automatic updates are off", () => {
    let installed: string | undefined = "1.12.2";
    const watch = createUpdateWatch({
      cwd: root,
      env: { OMEGA_HOME: path.join(root, "home"), OMEGA_NO_AUTO_UPDATE: "1" },
      running: "1.12.2",
      method,
      startCheck: () => undefined,
      installed: () => installed,
    });
    expect(watch.poll()).toBeUndefined();
    installed = undefined; // in the moment of the swap there is no package
    expect(watch.poll()).toBeUndefined();
    installed = "1.12.3";
    expect(watch.poll()?.("s1")).toBe(SAYS);
    expect(watch.poll()).toBeUndefined();
    installed = "1.12.1"; // a rollback is not news
    expect(watch.poll()).toBeUndefined();
    installed = "1.12.3";
    expect(watch.poll()).toBeUndefined();
    installed = "1.13.0";
    expect(watch.poll()?.(undefined)).toContain("Omega 1.13.0 is installed.");
  });

  it("is read from the package of the file the chat was started with, through its link", () => {
    const dir = path.join(root, "lib", "node_modules", "@future-agi", "omega");
    const bin = path.join(root, "bin", "omega");
    mkdirSync(dir, { recursive: true });
    mkdirSync(path.dirname(bin), { recursive: true });
    writeFileSync(path.join(dir, "omega-launch.cjs"), "");
    symlinkSync(path.join(dir, "omega-launch.cjs"), bin);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.12.2" }));
    expect(installedVersion(bin)).toBe("1.12.2");
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.12.3" }));
    expect(installedVersion(bin)).toBe("1.12.3");
    writeFileSync(path.join(dir, "package.json"), "{");
    expect(installedVersion(bin)).toBeUndefined();
    expect(installedVersion(path.join(root, "gone"))).toBeUndefined();
  });
});
