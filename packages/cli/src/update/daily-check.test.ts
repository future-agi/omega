import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatCommandIo } from "../chat/types.js";
import { createUpdateWatch } from "../chat/update-watch.js";
import { DAILY_CHECK_FILE, dailyCheckOf } from "./daily-check.js";
import {
  cachedUpdateNotice,
  persistUpdateCheckState,
  readUpdateCheckState,
  updateCheckDue,
} from "./start-notice.js";
import { maybeShowUpdateNotice, runUpdateCommand } from "./update-command.js";

const HOUR = 60 * 60 * 1000;
const cleanups: (() => unknown)[] = [];
const argv = [...process.argv];
afterEach(async () => {
  process.argv.splice(0, process.argv.length, ...argv);
  for (const clean of cleanups.splice(0)) await clean();
});

/** A copy as scripts/install-remote.sh lays it out, at version 1.0.0, with a home of its own. */
function copy(base = "http://127.0.0.1:9", choice?: string) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-daily-check-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const packageDir = path.join(root, "node_modules", "@omega", "cli");
  mkdirSync(packageDir, { recursive: true });
  const entry = path.join(packageDir, "omega-launch.cjs");
  writeFileSync(entry, "");
  const manifest = { name: "@omega/cli", version: "1.0.0", bin: { omega: "./omega-launch.cjs" } };
  writeFileSync(path.join(packageDir, "package.json"), JSON.stringify(manifest));
  const target = path.join(root, "node_modules", ".bin", "omega");
  writeFileSync(
    path.join(root, ".omega-install-owner"),
    `omega-cli-install-owner-v1\nid=remote.1.2\ninstall=${root}\ncommand=/home/u/.local/bin/omega\ntarget=${target}\n`,
  );
  writeFileSync(
    path.join(root, ".omega-release-source"),
    `omega-release-source-v1\nbase=${base}\nchannel=stable\n`,
  );
  if (choice !== undefined)
    writeFileSync(path.join(root, DAILY_CHECK_FILE), `omega-daily-check-v1\n${choice}\n`);
  process.argv.splice(1, process.argv.length - 1, entry);
  const home = path.join(root, "home");
  mkdirSync(home);
  const env = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, ...more });
  return { root, packageDir, entry, home, env };
}

/** What a chat that opens in this copy starts in the background: the arguments, or undefined for nothing. */
function startedBy(env: NodeJS.ProcessEnv, interactive = true): readonly string[] | undefined {
  let started: readonly string[] | undefined;
  maybeShowUpdateNotice(io().io, tmpdir(), env, {
    interactive,
    spawn: (_command, args) => {
      started = args.slice(1);
      return { unref: () => undefined };
    },
  });
  return started;
}

function io(env: NodeJS.ProcessEnv = {}) {
  let out = "";
  const stdout = { write: (text: string) => ((out += text), true) };
  return { io: { env, stdout } as unknown as ChatCommandIo, text: () => out };
}

/** A release server on this computer that counts what it is asked for. */
async function server(version: string, answer: "ok" | "broken" = "ok") {
  const asked: string[] = [];
  const http = createServer((request, response) => {
    asked.push(request.url ?? "");
    if (answer === "broken") return void response.writeHead(500).end();
    const sha256 = createHash("sha256").update("x").digest("hex");
    setTimeout(
      () => response.end(JSON.stringify({ version, url: "http://127.0.0.1:9/b.tgz", sha256 })),
      50,
    );
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => http.close(resolve)));
  return { asked, base: `http://127.0.0.1:${(http.address() as { port: number }).port}` };
}

const CHECK = ["update", "--check", "--background"];
const BUNDLE = { kind: "npm-bundle", version: "1.0.0" } as const;
/** The background process a chat starts. */
const check = (env: NodeJS.ProcessEnv) => runUpdateCommand(CHECK.slice(1), io(env).io, BUNDLE);

describe("the choice of an install-remote.sh copy", () => {
  it("is on or off only in a plain file beside an accepted receipt and a recorded server", () => {
    expect(dailyCheckOf(copy().packageDir)).toBeUndefined();
    expect(dailyCheckOf(copy(undefined, "on").packageDir)).toBe("on");
    expect(dailyCheckOf(copy(undefined, "off").packageDir)).toBe("off");
    expect(dailyCheckOf(copy(undefined, "daily").packageDir)).toBeUndefined();
    for (const gone of [".omega-install-owner", ".omega-release-source"]) {
      const made = copy(undefined, "on");
      rmSync(path.join(made.root, gone));
      expect(dailyCheckOf(made.packageDir), gone).toBeUndefined();
    }
    const linked = copy();
    writeFileSync(path.join(linked.root, "other"), "omega-daily-check-v1\non\n");
    symlinkSync(path.join(linked.root, "other"), path.join(linked.root, DAILY_CHECK_FILE));
    expect(dailyCheckOf(linked.packageDir)).toBeUndefined();
  });

  it("omega update --daily-check on and off write it, and nothing else in the install changes", async () => {
    const { root, packageDir, env } = copy("https://releases.example");
    const before = readdirSync(root);
    const run = async (...args: string[]) => {
      const out = io(env(args[0] === "quiet" ? { OMEGA_OFFLINE: "1" } : {}));
      const code = await runUpdateCommand(
        ["--daily-check", ...args.filter((arg) => arg !== "quiet")],
        out.io,
        BUNDLE,
      );
      return [code, out.text()];
    };
    expect(await run("on")).toEqual([0, expect.stringContaining("asks https://releases.example")]);
    expect(dailyCheckOf(packageDir)).toBe("on");
    expect(await run("quiet", "on")).toEqual([0, expect.stringContaining("stays silent for now")]);
    expect(await run("off")).toEqual([0, expect.stringContaining("the daily check is off")]);
    expect(dailyCheckOf(packageDir)).toBe("off");
    expect(readdirSync(root).filter((name) => !before.includes(name))).toEqual([DAILY_CHECK_FILE]);
    for (const wrong of [[], ["maybe"], ["on", "off"]]) expect((await run(...wrong))[0]).toBe(2);
    rmSync(path.join(root, ".omega-release-source"));
    expect(await run("on")).toEqual([1, expect.stringContaining("Nothing was changed")]);
  });
});

describe("what a chat of such a copy starts when it opens", () => {
  it("nothing when nobody chose or the check is off, and one look when it is on", () => {
    expect(startedBy(copy().env())).toBeUndefined();
    expect(startedBy(copy(undefined, "off").env())).toBeUndefined();
    expect(startedBy(copy(undefined, "on").env())).toEqual(CHECK);
  });

  it.each([
    ["OMEGA_NO_UPDATE_CHECK", { OMEGA_NO_UPDATE_CHECK: "1" }],
    ["OMEGA_NO_AUTO_UPDATE", { OMEGA_NO_AUTO_UPDATE: "1" }],
    ["OMEGA_AUTO_UPDATE=0", { OMEGA_AUTO_UPDATE: "0" }],
    ["OMEGA_OFFLINE", { OMEGA_OFFLINE: "1" }],
    ["CI", { CI: "true" }],
  ])("nothing with %s", (_name, more) => {
    expect(startedBy(copy(undefined, "on").env(more))).toBeUndefined();
  });

  it('nothing without a terminal, with "autoUpdate": false, and within a day of the last look', () => {
    expect(startedBy(copy(undefined, "on").env(), false)).toBeUndefined();
    const { home, env } = copy(undefined, "on");
    persistUpdateCheckState({ lastCheck: Date.now() - 23 * HOUR }, env());
    expect(startedBy(env())).toBeUndefined();
    persistUpdateCheckState({ lastCheck: Date.now() - 24 * HOUR }, env());
    expect(startedBy(env())).toEqual(CHECK);
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ autoUpdate: false }));
    expect(startedBy(env())).toBeUndefined();
  });

  it("OMEGA_AUTO_UPDATE=1 keeps the update after closing, and off also covers a server the person set", () => {
    const auto = { OMEGA_AUTO_UPDATE: "1" };
    const own = { OMEGA_RELEASE_BASE_URL: "https://r.example" };
    for (const choice of [undefined, "on", "off"])
      expect(startedBy(copy(undefined, choice).env(auto))).toEqual([
        "update",
        "--auto",
        "--background",
      ]);
    expect(startedBy(copy().env(own))).toEqual(CHECK);
    expect(startedBy(copy(undefined, "off").env(own))).toBeUndefined();
    expect(startedBy(copy(undefined, "off").env({ ...own, ...auto }))).toEqual(CHECK);
  });
});

describe("the look itself", () => {
  it("asks for the version once, stores it, and leaves the install alone", async () => {
    const { asked, base } = await server("1.2.0");
    const { root, packageDir, env } = copy(base, "on");
    const before = [readdirSync(root), readdirSync(path.dirname(packageDir))];
    expect(await check(env())).toBe(0);
    expect(asked).toEqual(["/stable/latest.json"]);
    const state = readUpdateCheckState(env());
    expect(state).toMatchObject({ latestVersion: "1.2.0", updateAvailable: true });
    expect(cachedUpdateNotice(state)).toContain("omega 1.2.0 is available");
    expect([readdirSync(root), readdirSync(path.dirname(packageDir))]).toEqual(before);
    expect(await check(env())).toBe(0); // the day is taken
    expect(asked).toHaveLength(1);
  });

  it("two windows that open together send one request", async () => {
    const { asked, base } = await server("1.2.0");
    const { env } = copy(base, "on");
    await Promise.all([check(env()), check(env()), check(env())]);
    expect(asked).toHaveLength(1);
    expect(existsSync(path.join(env()["OMEGA_HOME"]!, "auto-update.lock"))).toBe(false);
  });

  it.each(["broken", "gone"])("a server that is %s does not take the day", async (how) => {
    const base = how === "broken" ? (await server("1.2.0", "broken")).base : "http://127.0.0.1:9";
    const { env } = copy(base, "on");
    const known = { latestVersion: "1.1.0", updateAvailable: true, skippedVersion: "1.0.5" };
    persistUpdateCheckState({ lastCheck: Date.now() - 25 * HOUR, ...known }, env());
    expect(await check(env())).toBe(0);
    const state = readUpdateCheckState(env());
    expect(state).toMatchObject(known);
    expect(updateCheckDue(state, Date.now() + 0.9 * HOUR)).toBe(false);
    expect(updateCheckDue(state, Date.now() + HOUR)).toBe(true);
  });

  it("a version the person went back from is not announced again, a later one is", async () => {
    for (const [offered, announced] of [
      ["1.2.0", undefined],
      ["1.3.0", expect.stringContaining("omega 1.3.0 is available")],
    ] as const) {
      const { base } = await server(offered);
      const { env } = copy(base, "on");
      persistUpdateCheckState({ skippedVersion: "1.2.0" }, env());
      await check(env());
      expect(readUpdateCheckState(env())?.skippedVersion).toBe("1.2.0");
      expect(cachedUpdateNotice(readUpdateCheckState(env()))).toEqual(announced);
    }
  });
});

describe("a chat that stays open", () => {
  it("has the look run again after a day while the check is on, and lets the look take the day", () => {
    const { root, env } = copy(undefined, "on");
    const file = path.join(root, DAILY_CHECK_FILE);
    let at = Date.now();
    let looks = 0;
    const watch = createUpdateWatch({
      cwd: tmpdir(),
      env: env(),
      running: "1.0.0",
      method: BUNDLE,
      now: () => at,
      startCheck: () => (looks += 1),
    });
    watch.poll();
    expect(looks).toBe(0); // the launch has just started one
    at += HOUR;
    writeFileSync(file, "omega-daily-check-v1\noff\n");
    watch.poll();
    expect(looks).toBe(0);
    writeFileSync(file, "omega-daily-check-v1\non\n");
    watch.poll();
    watch.poll();
    expect(looks).toBe(1);
    expect(readUpdateCheckState(env())?.lastCheck).toBeUndefined();
    persistUpdateCheckState(
      { lastCheck: at, latestVersion: "1.2.0", updateAvailable: true },
      env(),
    );
    expect(watch.poll()?.("chat-7")).toBe(
      "Omega 1.2.0 is available. To use it: close this chat, run omega update --yes, then open this chat again with: omega chat --session chat-7",
    );
    expect(watch.poll()).toBeUndefined();
  });

  it("starts no second updater for a copy that updates itself or whose server the person named", () => {
    for (const more of [
      { OMEGA_AUTO_UPDATE: "1" },
      { OMEGA_RELEASE_BASE_URL: "https://r.example" },
    ]) {
      const { env } = copy(undefined, "on");
      let looks = 0;
      const watch = createUpdateWatch({
        cwd: tmpdir(),
        env: env(more),
        method: BUNDLE,
        now: () => Date.now() + looks,
        startCheck: () => (looks += 1),
      });
      watch.poll();
      expect(looks).toBe(0);
    }
  });
});

describe("the notice of the next start", () => {
  it("does not offer the version the installer has put in place since", () => {
    for (const [found, said] of [
      ["1.0.0", ""],
      ["0.9.0", ""],
      ["1.2.0", expect.stringContaining("omega 1.2.0 is available")],
    ] as const) {
      const { env } = copy(undefined, "on");
      persistUpdateCheckState(
        { lastCheck: Date.now(), latestVersion: found, updateAvailable: true },
        env(),
      );
      const out = io();
      maybeShowUpdateNotice(out.io, tmpdir(), env(), { interactive: true });
      expect(out.text()).toEqual(said);
    }
  });
});

describe("the offer after omega update", () => {
  const OFFER = "Turn it on: omega update --daily-check on";
  const update = async (made: ReturnType<typeof copy>, more: NodeJS.ProcessEnv = {}) => {
    const out = io(made.env(more));
    await runUpdateCommand([], out.io, BUNDLE);
    return out.text();
  };

  it("is one line for a copy nobody chose for, and never comes after a choice or a switch against updates", async () => {
    const { base } = await server("1.0.0");
    const text = await update(copy(base));
    expect(text).toContain("already up to date");
    expect(text.split("\n").filter((line) => line.includes("--daily-check"))).toHaveLength(1);
    expect(text).toContain(OFFER);
    for (const choice of ["on", "off"])
      expect(await update(copy(base, choice))).not.toContain(OFFER);
    for (const more of [
      { OMEGA_NO_UPDATE_CHECK: "1" },
      { OMEGA_NO_AUTO_UPDATE: "1" },
      { OMEGA_AUTO_UPDATE: "1" },
      { OMEGA_RELEASE_BASE_URL: base },
    ])
      expect(await update(copy(base), more)).not.toContain(OFFER);
  });
});
