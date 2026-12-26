// A copy of omega that pnpm, Yarn or bun installed: who owns it, which command it names, and from when. The folders are
// the ones pnpm 10 to 12, Yarn 1 to 4 and bun 1 make; no test runs one of them or reaches the network.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { availableLine } from "../chat/update-watch.js";
import {
  localTime,
  oldEnough,
  otherOwnerOf,
  timesOf,
  ownerUpdateCommand,
  type OtherOwner,
} from "./other-owner.js";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import {
  runPackageManagerUpdate,
  type PackageManagerInstall,
  type PackageManagerSeams,
} from "./package-manager-update.js";
import { readUpdateCheckState } from "./start-notice.js";
import { detectInstallMethod, runUpdateCommand } from "./update-command.js";

const PACKAGE = "@future-agi/omega";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-owner-")));
  roots.push(root);
  return root;
}

/** Writes a published copy into `modules` and `files` beside it, both below a new folder; gives the copy's folder. */
function copy(modules: string, files: Readonly<Record<string, string>> = {}): string {
  const root = scratch();
  const dir = path.join(root, modules, PACKAGE);
  mkdirSync(dir, { recursive: true });
  const published = { cli: PACKAGE, core: `${PACKAGE}-core`, sdk: `${PACKAGE}-sdk` };
  const manifest = {
    name: PACKAGE,
    version: "1.10.1",
    bin: { omega: "./omega-launch.cjs" },
    omegaRelease: { schemaVersion: 1, published },
  };
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  writeFileSync(path.join(dir, "omega-launch.cjs"), "// entry\n");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return dir;
}

const pnpm = (version: string): string => `{ "packageManager": "pnpm@${version}" }`;
const cases: readonly [
  name: string,
  modules: string,
  files: Readonly<Record<string, string>>,
  owner: OtherOwner | undefined,
  command: string,
][] = [
  [
    "pnpm 10, global",
    "pnpm/global/5/.pnpm/@future-agi+omega@1.10.1/node_modules",
    {},
    { manager: "pnpm", global: true, waits: false },
    `pnpm update -g --latest ${PACKAGE}`,
  ],
  [
    "pnpm 10, in a project",
    "p/node_modules/.pnpm/@future-agi+omega@1.10.1/node_modules",
    { "p/node_modules/.modules.yaml": pnpm("10.34.10") },
    { manager: "pnpm", global: false, waits: false },
    `pnpm update --latest ${PACKAGE}`,
  ],
  [
    "pnpm 12, in a project",
    "p/node_modules/.pnpm/@future-agi+omega@1.10.1/node_modules",
    { "p/node_modules/.modules.yaml": pnpm("12.30.1") },
    { manager: "pnpm", global: false, waits: true },
    `pnpm update --latest ${PACKAGE}`,
  ],
  [
    "Yarn 1, global",
    ".config/yarn/global/node_modules",
    { ".config/yarn/global/yarn.lock": "# yarn lockfile v1\n" },
    { manager: "Yarn", global: true, waits: false },
    `yarn global upgrade --latest ${PACKAGE}`,
  ],
  [
    "Yarn 1, in a project",
    "p/node_modules",
    { "p/yarn.lock": "# yarn lockfile v1\n" },
    { manager: "Yarn", global: false, waits: false },
    `yarn upgrade --latest ${PACKAGE}`,
  ],
  [
    "Yarn 4, in a project",
    "p/node_modules",
    { "p/yarn.lock": "__metadata:\n  version: 9\n" },
    { manager: "Yarn", global: false, waits: true },
    `yarn up ${PACKAGE}`,
  ],
  [
    "Yarn 3, in a project",
    "p/node_modules",
    { "p/yarn.lock": "# generated\n\n__metadata:\n  version: 6\n  cacheKey: 8\n" },
    { manager: "Yarn", global: false, waits: false, yarnUp: true },
    `yarn up ${PACKAGE}`,
  ],
  [
    "Yarn 3, unplugged",
    "p/.yarn/unplugged/omega-npm-1.10.1-ab12/node_modules",
    { "p/yarn.lock": "__metadata:\n  version: 6\n" },
    { manager: "Yarn", global: false, waits: false, yarnUp: true },
    `yarn up ${PACKAGE}`,
  ],
  [
    "Yarn 4, unplugged",
    "p/.yarn/unplugged/omega-npm-1.10.1-ab12/node_modules",
    { "p/yarn.lock": "__metadata:\n  version: 8\n" },
    { manager: "Yarn", global: false, waits: true },
    `yarn up ${PACKAGE}`,
  ],
  [
    "bun, global",
    ".bun/install/global/node_modules",
    { ".bun/install/global/bun.lock": "{}" },
    { manager: "bun", global: true, waits: false },
    `bun update -g --latest ${PACKAGE}`,
  ],
  [
    "bun, in a project",
    "p/node_modules",
    { "p/bun.lock": "{}" },
    { manager: "bun", global: false, waits: false },
    `bun update --latest ${PACKAGE}`,
  ],
  [
    "bun, in a workspace, from its store",
    "p/node_modules/.bun/@future-agi+omega@1.10.1/node_modules",
    { "p/bun.lock": "{}" },
    { manager: "bun", global: false, waits: false },
    `bun update --latest ${PACKAGE}`,
  ],
  [
    "npm, in a project that also has a Yarn lockfile",
    "p/node_modules",
    { "p/yarn.lock": "__metadata:\n", "p/node_modules/.package-lock.json": "{}" },
    undefined,
    "",
  ],
  ["npm, global", "prefix/lib/node_modules", {}, undefined, ""],
];

/** What a yarn.lock with this text says about its owner. */
function ownerOfLock(lock: string) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-yarn-lock-"));
  try {
    const copy = path.join(root, "node_modules", "@futureagi", "omega");
    mkdirSync(copy, { recursive: true });
    writeFileSync(path.join(root, "yarn.lock"), lock);
    return otherOwnerOf(realpathSync(copy));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the lines of a yarn.lock", () => {
  const yarn1 = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@babel/code-frame@^7.0.0":
  version "7.26.2"
  resolved "https://registry.yarnpkg.com/@babel/code-frame/-/code-frame-7.26.2.tgz#4b5fabb97d3e5b6d3a4a3c8b6b5f0f6e2e8c4d5a"
  dependencies:
    js-tokens "^4.0.0"
`;
  const berry = (
    version: number,
    cacheKey: string,
  ) => `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: ${version}
  cacheKey: ${cacheKey}

"@babel/code-frame@npm:^7.0.0":
  version: 7.26.2
  resolution: "@babel/code-frame@npm:7.26.2"
  languageName: node
  linkType: hard
`;
  const old = { manager: "Yarn", global: false, waits: false, yarnUp: true };
  const four = { manager: "Yarn", global: false, waits: true };

  it.each([
    ["Yarn 1", yarn1, { manager: "Yarn", global: false, waits: false }],
    ["Yarn 2", berry(4, "7"), old],
    ["Yarn 3", berry(6, "8"), old],
    ["Yarn 3 with the line ends of Windows", berry(6, "8").replaceAll("\n", "\r\n"), old],
    ["Yarn 4", berry(8, "10c0"), four],
    ["Yarn 4 with the line ends of Windows", berry(8, "10c0").replaceAll("\n", "\r\n"), four],
    ["a version behind other lines", "__metadata:\n  cacheKey: 8\n  version: 6\n", old],
    [
      "the version of a package, which is not that of the file",
      '__metadata:\n  cacheKey: 8\n\n"a@npm:1":\n  version: 1.0.0\n',
      four,
    ],
    ["a file that ends early", "__metadata:", four],
    ["an empty file", "", four],
  ])("say who it was: %s", (_name, lock, owner) => {
    expect(ownerOfLock(lock)).toEqual(owner);
  });

  it.each([
    ["many lines that begin with blanks", `__metadata:\n${`${" ".repeat(60)}\n`.repeat(82_000)}`],
    ["one line of blanks", `__metadata:\n${" ".repeat(5_000_000)}\n`],
    ["many heads", "__metadata:\n  a\n".repeat(300_000)],
  ])("are read once, also in a file of 5 MB: %s", (_name, lock) => {
    const start = performance.now();
    expect(ownerOfLock(lock)).toEqual(four);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("who installed this copy", () => {
  it.each(cases)("%s", (_name, modules, files, owner, command) => {
    const dir = copy(modules, files);
    expect(otherOwnerOf(dir)).toEqual(owner);
    const method = detectInstallMethod(path.join(dir, "omega-launch.cjs"));
    expect(method.kind === "npm-registry" ? method.owner : method).toEqual(owner);
    if (owner === undefined) return;
    expect(method).not.toHaveProperty("prefix"); // npm never writes into another program's folder
    expect(ownerUpdateCommand(owner, PACKAGE)).toBe(command);
  });

  it("pnpm 11 and later keep global copies in the store; only a project that has this very copy owns it", () => {
    const real = `/home/ana/pnpm/store/v11/links/${PACKAGE}/1.10.1/ab12/node_modules/${PACKAGE}`;
    const started = `/home/ana/pnpm/global/v11/cd34/node_modules/${PACKAGE}/omega-launch.cjs`;
    expect(otherOwnerOf(real, started)).toEqual({ manager: "pnpm", global: true, waits: true });
    expect(otherOwnerOf(real)).toEqual({ manager: "pnpm", global: true, waits: true });
    const stored = copy("pnpm/store/v11/links/@future-agi/omega/1.10.1/ab12/node_modules");
    const project = path.join(scratch(), "p");
    const inProject = path.join(project, "node_modules", PACKAGE);
    mkdirSync(path.dirname(inProject), { recursive: true });
    mkdirSync(path.join(project, "src"));
    symlinkSync(stored, inProject);
    expect(otherOwnerOf(stored, stored, path.join(project, "src"))?.global).toBe(false);
    expect(otherOwnerOf(stored, stored, scratch())?.global).toBe(true);
    const windows = `C:\\pnpm\\global\\v11\\cd34\\node_modules\\@future-agi\\omega\\omega-launch.cjs`;
    expect(otherOwnerOf(real.replaceAll("/", "\\"), windows)?.global).toBe(true);
  });
});

const TIMES = {
  latest: "1.12.0",
  time: {
    created: "2026-12-01T00:00:00.000Z",
    modified: "2026-12-25T09:13:44.000Z",
    "1.9.0": "2026-12-21T05:59:53.351Z",
    "1.9.1": "2026-12-24T10:49:48.589Z",
    "1.10.1": "2026-12-25T04:44:59.121Z",
    "1.12.0": "2026-12-25T09:13:43.996Z",
    "1.13.0-rc.1": "2026-12-01T00:00:00.000Z",
    "2.0.0": "2026-12-01T00:00:00.000Z", // published once, and not the latest any more
  },
} as const;
const at = (time: string): number => new Date(time).getTime();

describe("what omega update says for a copy of pnpm, Yarn or bun", () => {
  const PNPM: OtherOwner = { manager: "pnpm", global: true, waits: true };
  async function ask(
    args: readonly string[],
    now: string,
    current = "1.10.1",
    owner = PNPM,
    seams: PackageManagerSeams = {},
  ): Promise<{ code: number; text: string; env: NodeJS.ProcessEnv }> {
    const env = { OMEGA_HOME: path.join(scratch(), "home") };
    const method: PackageManagerInstall = {
      kind: "npm-registry",
      packageName: PACKAGE,
      version: current,
      owner,
    };
    let text = "";
    const io = { env, stdout: { write: (value: string) => ((text += value), true) } };
    const run = (): never => {
      throw new Error("omega ran a package manager");
    };
    const all = {
      versionTimes: async () => TIMES,
      fetchLatestVersion: async () => "1.12.0",
      now: () => at(now),
      runStep: run,
      ...seams,
    };
    return {
      code: await runPackageManagerUpdate({ args, io, env, method, seams: all }),
      text,
      env,
    };
  }

  it("finds the newest version that is a day old, never a prerelease or one above the latest", () => {
    expect(oldEnough(TIMES, at("2026-12-25T09:42:00Z"))).toBe("1.9.0");
    expect(oldEnough(TIMES, at("2026-12-25T10:50:00Z"))).toBe("1.9.1");
    expect(oldEnough(TIMES, at("2026-12-26T09:14:00Z"))).toBe("1.12.0");
    expect(oldEnough({ latest: "1.0.0", time: { "1.0.0": 7 } }, Date.now())).toBeUndefined();
  });

  it("never offers a version that was taken back: npm keeps its time, and not the version", () => {
    const now = at("2026-12-25T10:50:00Z");
    const answer = { "dist-tags": { latest: "1.12.0" }, time: TIMES.time };
    const all = { "1.9.0": {}, "1.9.1": {}, "1.10.1": {}, "1.12.0": {} };
    const best = (versions: object): string | undefined => {
      const times = timesOf({ ...answer, versions });
      return times === undefined ? undefined : oldEnough(times, now);
    };
    expect(best(all)).toBe("1.9.1");
    expect(best({ "1.9.0": {}, "1.12.0": {} })).toBe("1.9.0");
    expect(timesOf({ ...answer, versions: null })).toBeUndefined();
    expect(timesOf(null)).toBeUndefined();
  });

  it("before that: says the new version is held back, until when, and warns of @latest; the chat says nothing", async () => {
    const came = localTime(new Date("2026-12-25T09:13:43.996Z"));
    const from = localTime(new Date("2026-12-26T09:14:43.996Z"));
    const words =
      `1.12.0 came out on ${came} (you have 1.10.1). pnpm installs a new version only when it is a day old, unless you set another time.\n` +
      `  From ${from}, update with: \`pnpm update -g --latest ${PACKAGE}\`.\n` +
      `  Do not install \`${PACKAGE}@latest\` before that: pnpm can put back an older version than yours.\n`;
    const check = await ask(["--check"], "2026-12-25T09:42:00Z");
    expect(check).toMatchObject({ code: 0, text: `omega update — ${words}` });
    expect(readUpdateCheckState(check.env)).toMatchObject({ updateAvailable: false });
    const typed = await ask([], "2026-12-25T09:42:00Z");
    expect(typed).toMatchObject({
      code: 0,
      text: `omega update — installed by pnpm (omega 1.10.1), so omega changes nothing itself.\n  ${words}`,
    });
    expect((await ask(["--yes"], "2026-12-25T09:42:00Z")).code).toBe(1);
    const background = await ask(["--check", "--background"], "2026-12-25T09:42:00Z");
    expect(background).toMatchObject({ code: 0, text: "" });
    expect(readUpdateCheckState(background.env)).toMatchObject({ updateAvailable: false });
  });

  it("after it: the command, and the chat's line names the same one", async () => {
    const check = await ask(["--check"], "2026-12-26T09:14:00Z");
    expect(check).toMatchObject({
      code: 0,
      text: `omega update — 1.12.0 is available (you have 1.10.1).\n  update with: \`pnpm update -g --latest ${PACKAGE}\`.\n`,
    });
    const background = await ask(["--check", "--background"], "2026-12-26T09:14:00Z");
    expect(readUpdateCheckState(background.env)).toMatchObject({
      updateAvailable: true,
      latestVersion: "1.12.0",
    });
    const line = (owner: OtherOwner): string | undefined =>
      availableLine(
        { kind: "npm-registry", packageName: PACKAGE, version: "1.10.1", owner },
        "1.12.0",
        "linux",
        () => true,
      )?.("abc");
    expect(line(PNPM)).toBe(
      `Omega 1.12.0 is available. To use it: close this chat, run pnpm update -g --latest ${PACKAGE}, then open this chat again with: omega chat --session abc`,
    );
    expect(line({ manager: "Yarn", global: false, waits: true })).toBe(
      `Omega 1.12.0 is available. To use it: close this chat, run yarn up ${PACKAGE} in that project, then open this chat again with: yarn omega chat --session abc`,
    );
  });

  it("names both when an older new version is ready and a newer one is held back", async () => {
    const { text } = await ask(["--check"], "2026-12-25T10:50:00Z", "1.9.0");
    expect(text).toContain(
      "omega update — 1.9.1 is available (you have 1.9.0).\n  update with: `pnpm",
    );
    expect(text).toContain("  1.12.0 came out on ");
    expect(text).toContain(" too. pnpm installs a new version only when it is a day old");
  });

  it("bun and Yarn 1 hold nothing back, and a version older than the installed one is never offered", async () => {
    const bun: OtherOwner = { manager: "bun", global: false, waits: false };
    const early = await ask(["--check"], "2026-12-25T09:42:00Z", "1.10.1", bun);
    expect(early.text).toBe(
      `omega update — 1.12.0 is available (you have 1.10.1).\n  update with: \`bun update --latest ${PACKAGE}\` in that project.\n`,
    );
    const ahead = await ask([], "2026-12-25T09:42:00Z", "1.12.1");
    expect(ahead).toMatchObject({ code: 0, text: "omega update — up to date (1.12.1).\n" });
    const offline = { versionTimes: async () => undefined };
    const lost = await ask(["--check"], "2026-12-25T09:42:00Z", "1.10.1", PNPM, offline);
    expect(lost).toMatchObject({ code: 1, text: expect.stringContaining("couldn't check") });
  });

  it("a rollback names the owner's command, and runs nothing", async () => {
    let text = "";
    const io = { env: {}, stdout: { write: (value: string) => ((text += value), true) } };
    const method = {
      kind: "npm-registry",
      packageName: PACKAGE,
      version: "1.10.1",
      owner: PNPM,
    } as const;
    expect(await runUpdateCommand(["rollback"], io, method)).toBe(0);
    expect(text).toContain(`installed by pnpm, so omega changes nothing itself.`);
    expect(text).toContain(`pnpm add -g ${PACKAGE}@<version>\n`);
    expect(await runUpdateCommand(["rollback", "--yes"], io, method)).toBe(1);
  });
});

describe("an npm that gives the installed version again although a newer one is out", () => {
  it("is not called up to date, says why, and keeps the notice", async () => {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    writeNpmInstall(prefix, "1.10.1");
    const env = { OMEGA_HOME: path.join(root, "home"), PATH: process.env["PATH"] };
    let text = "";
    const io = { env, stdout: { write: (value: string) => ((text += value), true) } };
    const code = await runPackageManagerUpdate({
      args: [],
      io,
      env,
      method: { kind: "npm-registry", packageName: PACKAGE, version: "1.10.1", prefix },
      seams: {
        fetchLatestVersion: async () => "1.12.0",
        publishedAt: async () => TIMES.time["1.12.0"],
        publishedSize: async () => undefined,
        otherInstallProcesses: () => [],
        platform: "linux",
        runStep: (step) => {
          if (step.tool === "npm") writeNpmInstall(step.prefix, "1.10.1");
          return { status: 0 };
        },
      },
    });
    expect(code).toBe(1);
    expect(text).toContain(
      "  ✗ not updated: npm gave omega 1.10.1 again, the installed version.\n",
    );
    expect(text).toContain("Run `omega update` again once it is old enough for them.\n");
    expect(text).not.toContain("up to date");
    expect(readUpdateCheckState(env)).toMatchObject({
      updateAvailable: true,
      latestVersion: "1.12.0",
    });
  });
});
