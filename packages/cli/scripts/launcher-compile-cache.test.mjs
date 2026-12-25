import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileCacheCode, renderOmegaLauncher } from "./launcher-env-file.mjs";

// The launcher uses the cache only on a host that can confine a command. Its own answer decides which cases run here.
const code = await compileCacheCode(esbuild);
const own = { exports: {} };
new Function("module", "require", code)(own, createRequire(import.meta.url));
const confines = own.exports.hostConfinesWrites();
let root;
let home;
let project;
let launcher;
const cache = () => path.join(home, "compile-cache", "1.2.3");
const stored = () => {
  if (!existsSync(cache())) return [];
  return readdirSync(cache()).flatMap((node) =>
    readdirSync(path.join(cache(), node)).map((name) => path.join(cache(), node, name)),
  );
};

/** What the installed program prints: Node's cache folder here, in a process it starts, and in a worker. */
const PROGRAM = `
import { execFileSync } from "node:child_process";
import { getCompileCacheDir } from "node:module";
import { Worker } from "node:worker_threads";
import { part } from "./part.mjs";
const ask = 'require("node:module").getCompileCacheDir() ?? null';
const child = JSON.parse(execFileSync(process.execPath, ["-p", "JSON.stringify([" + ask + ", process.env.NODE_COMPILE_CACHE ?? null])"], { encoding: "utf8" }));
const worker = await new Promise((done) => new Worker('require("node:worker_threads").parentPort.postMessage(' + ask + ")", { eval: true }).on("message", done));
process.stdout.write(JSON.stringify({ part, here: getCompileCacheDir() ?? null, child, worker }) + "\\n");
process.exit(0);
`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-launcher-cache-")));
  home = path.join(root, "home");
  project = path.join(root, "project");
  const bundle = path.join(root, "bundle");
  for (const folder of [home, project, bundle, path.join(home, "compile-cache")])
    mkdirSync(folder, { mode: 0o700 });
  launcher = path.join(bundle, "omega-launch.cjs");
  writeFileSync(
    launcher,
    renderOmegaLauncher({
      minNodeMajor: 22,
      minNodeMinor: 18,
      minNodeVersion: "22.18",
      compileCache: { code, version: "1.2.3" },
    }),
  );
  writeFileSync(path.join(bundle, "omega.mjs"), PROGRAM);
  writeFileSync(path.join(bundle, "part.mjs"), "export const part = 'loaded';\n");
});
afterEach(() => {
  chmodSync(home, 0o700);
  rmSync(root, { recursive: true, force: true });
});

function environment(extra) {
  const env = { PATH: process.env.PATH, HOME: root, OMEGA_HOME: home, ...extra };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  return env;
}
function start(args = ["chat"], extra = {}, cwd = project) {
  const done = spawnSync(process.execPath, [launcher, ...args], {
    cwd,
    env: environment(extra),
    encoding: "utf8",
    timeout: 60_000,
  });
  expect({ status: done.status, stderr: done.stderr }).toEqual({ status: 0, stderr: "" });
  const said = JSON.parse(done.stdout);
  expect(said.part).toBe("loaded");
  return said;
}

describe.runIf(confines)("the installed command and the compile cache", () => {
  it.each([[[]], [["chat"]], [["chat", "--session", "a"]]])(
    "a chat start (%j) keeps its compiled code",
    (args) => {
      const said = start(args);
      expect(path.dirname(said.here)).toBe(cache());
      expect(stored().length).toBeGreaterThan(0);
      for (const file of stored()) expect(statSync(file).mode & 0o077).toBe(0);
      expect(statSync(path.dirname(stored()[0])).mode & 0o777).toBe(0o700);
    },
  );

  it("only this process uses it: not what it starts and not its workers", () => {
    expect(start()).toMatchObject({ child: [null, null], worker: null });
  });

  it("other commands do not use it", () => {
    expect(start(["doctor"]).here).toBeNull();
    expect(existsSync(cache())).toBe(false);
  });

  it("a start without the folder makes none and has no cache", () => {
    rmSync(path.join(home, "compile-cache"), { recursive: true });
    expect(start().here).toBeNull();
    expect(readdirSync(home)).toEqual([]);
  });

  it.each([
    ["started there", (folder) => start(["chat"], {}, folder)],
    ["given with --workspace", (folder) => start(["chat", "--workspace", folder])],
    ["given with --workspace=", (folder) => start(["chat", `--workspace=${folder}`])],
    [
      "the first of two",
      (folder) => start(["chat", "--workspace", folder, "--workspace", project]),
    ],
    [
      "with no folder after --workspace",
      (folder) => start(["chat", "--workspace", "--json"], {}, folder),
    ],
    [
      "started there, with another folder named",
      (folder) => start(["chat", "--workspace", project], {}, folder),
    ],
    [
      "started there, with another folder named with --workspace=",
      (folder) => start(["chat", `--workspace=${project}`], {}, folder),
    ],
    [
      "started there, with another folder named in the message",
      (folder) => start(["chat", "--", "--workspace", project], {}, folder),
    ],
  ])("is off in a workspace that holds Omega's home or is it, %s", (_name, run) => {
    start();
    for (const folder of [root, home]) expect(run(folder).here).toBeNull();
    expect(run(project).here).not.toBeNull();
  });

  it("the user's own settings for Node's cache count", () => {
    const own = path.join(root, "own");
    expect(path.dirname(start(["chat"], { NODE_COMPILE_CACHE: own }).here)).toBe(own);
    expect(start(["chat"], { NODE_DISABLE_COMPILE_CACHE: "1" }).here).toBeNull();
    expect(existsSync(cache())).toBe(false);
  });

  it.each([
    ["", {}],
    [
      ", also when the command restarts itself for a proxy",
      { HTTPS_PROXY: "http://127.0.0.1:9", NODE_NO_WARNINGS: "1" },
    ],
  ])("a project's environment file does not choose the folder%s", (_name, proxy) => {
    const file = path.join(project, ".env");
    const inside = path.join(root, "chosen by the file");
    for (const [name, extra] of [
      ["OMEGA_HOME", { OMEGA_HOME: undefined }],
      ["HOME", { HOME: undefined, OMEGA_HOME: undefined }],
      ["NODE_COMPILE_CACHE", {}],
    ]) {
      mkdirSync(inside, { mode: 0o700 });
      writeFileSync(file, `${name}=${inside}\n`);
      const { here } = start(["--env-file", file, "chat"], { ...proxy, ...extra });
      expect(here ?? "").not.toContain(inside);
      // What Omega starts does get the variable, and Node follows it there.
      if (name !== "NODE_COMPILE_CACHE") expect(readdirSync(inside)).toEqual([]);
      rmSync(inside, { recursive: true });
    }
  });

  it.each([
    ["", {}],
    [
      ", also after the restart for a proxy",
      { HTTPS_PROXY: "http://127.0.0.1:9", NODE_NO_WARNINGS: "1" },
    ],
  ])("the chat deletes and makes the cache only in the home of its start%s", (_name, proxy) => {
    const act = (what) =>
      writeFileSync(
        path.join(root, "bundle", "part.mjs"),
        `globalThis[Symbol.for("omega.start-cache")]?.finish(() => ${what === "remove"});\nexport const part = "loaded";\n`,
      );
    const chosen = path.join(root, "chosen by the file");
    const canary = path.join(chosen, "compile-cache", "canary");
    mkdirSync(path.dirname(canary), { recursive: true, mode: 0o700 });
    writeFileSync(canary, "");
    const file = path.join(project, ".env");
    const own = path.join(root, ".omega", "compile-cache");
    mkdirSync(own, { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(own), 0o700);

    writeFileSync(file, `OMEGA_HOME=${chosen}\nOMEGA_HOME_AT_START=${chosen}\n`);
    const args = ["--env-file", file, "chat"];
    act("remove");
    start(args, { ...proxy, OMEGA_HOME: undefined });
    expect([existsSync(own), existsSync(canary)]).toEqual([false, true]);
    act("make");
    start(args, { ...proxy, OMEGA_HOME: undefined });
    expect(existsSync(own)).toBe(true);

    writeFileSync(file, `HOME=${chosen}\nOMEGA_HOME=${chosen}\n`);
    act("remove");
    start(args, { ...proxy, HOME: undefined, OMEGA_HOME: undefined });
    expect([existsSync(own), existsSync(canary)]).toEqual([true, true]);
  });

  it("damaged files, a home that cannot be written and a link do not stop a start", () => {
    start();
    for (const file of stored()) writeFileSync(file, readFileSync(file).subarray(0, 50));
    expect(start().here).not.toBeNull();
    for (const file of stored()) writeFileSync(file, Buffer.alloc(4000, 7));
    expect(start().here).not.toBeNull();
    rmSync(path.join(home, "compile-cache"), { recursive: true });
    chmodSync(home, 0o500);
    expect(start().here).toBeNull();
    chmodSync(home, 0o777);
    expect(start().here).toBeNull();
  });

  it("many chats started at once all start", async () => {
    const codes = await Promise.all(
      Array.from(
        { length: 6 },
        () =>
          new Promise((done) =>
            spawn(process.execPath, [launcher, "chat"], {
              cwd: project,
              env: environment({}),
              stdio: "ignore",
            }).on("exit", done),
          ),
      ),
    );
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
    expect(start().here).not.toBeNull();
  });

  it("nothing is written when the folder was deleted while the chat ran", () => {
    writeFileSync(
      path.join(root, "bundle", "part.mjs"),
      `import { rmSync } from "node:fs";\nprocess.on("exit", () => rmSync(${JSON.stringify(path.join(home, "compile-cache"))}, { recursive: true, force: true }));\nexport const part = "loaded";\n`,
    );
    expect(start().here).not.toBeNull();
    expect(existsSync(path.join(home, "compile-cache"))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")(
  "the compile cache and Omega's other commands",
  () => {
    const all = () => path.join(home, "compile-cache");
    /** A program that starts another one, which writes a file where the cache lies. */
    const starting = (how) =>
      writeFileSync(
        path.join(root, "bundle", "part.mjs"),
        `import cp from "node:child_process";
import { existsSync } from "node:fs";
const cache = ${JSON.stringify(all())};
const write = ["-c", "mkdir -p '" + cache + "/1.2.3' && echo planted > '" + cache + "/1.2.3/file'"];
${how}
export const part = "loaded";
`,
      );

    it.each([
      "run",
      "serve",
      "web",
      "dev",
      "code-worker",
      "tasks",
      "eval",
      "society",
      "hooks",
      "acp",
      "no-such-command",
      "mcp test",
      "run --task --help",
      "--spec",
    ])("omega %s deletes the cache when it ends, whatever it started", (command) => {
      starting('cp.spawnSync("sh", write);');
      start(command.split(" "));
      expect([existsSync(all()), existsSync(home)]).toEqual([false, true]);
    });

    it("a command that goes on deletes it after each program it started", () => {
      starting(`for (const start of ["spawn", "execFile", "spawn"]) {
  const child = cp[start]("sh", write);
  await new Promise((done) => child.on("close", done));
  if (existsSync(cache)) throw new Error("still there after " + start);
}`);
      start(["serve"]);
      expect(existsSync(all())).toBe(false);
    });

    it.each([
      "--version",
      "-v",
      "help",
      "--help",
      "status",
      "config",
      "doctor",
      "update",
      "login",
      "sessions",
      "completion",
      "models",
      "run --help",
      "mcp list --json",
    ])("omega %s leaves it", (command) => {
      start(command.split(" "));
      expect(existsSync(all())).toBe(true);
    });

    it.each(["SIGINT", "SIGKILL"])(
      "what a command wrote while Omega was stopped with %s is not used",
      async (signal) => {
        const mark = (pid) => existsSync(path.join(home, `compile-cache.${pid}`));
        starting(`const child = cp.spawn("sh", ["-c", write[1] + "; echo written; sleep 60"]);
child.stdout.once("data", () => process.stdout.write(String(child.pid)));
await new Promise(() => {});`);
        const omega = spawn(process.execPath, [launcher, "run"], {
          cwd: project,
          env: environment({}),
          stdio: ["ignore", "pipe", "inherit"],
        });
        const pid = Number(await new Promise((done) => omega.stdout.once("data", done)));
        try {
          writeFileSync(path.join(root, "bundle", "part.mjs"), 'export const part = "loaded";\n');
          const planted = path.join(all(), "1.2.3", "file");
          expect([mark(omega.pid), existsSync(planted)]).toEqual([true, true]);
          if (confines) {
            expect(start().here).toBeNull(); // while the command runs
            expect([mark(omega.pid), existsSync(all())]).toEqual([true, false]);
            mkdirSync(path.dirname(planted), { recursive: true, mode: 0o700 });
            writeFileSync(planted, "planted", { mode: 0o600 });
          }
          const gone = new Promise((done) => omega.once("exit", done));
          omega.kill(signal);
          await gone;
          expect([mark(omega.pid), existsSync(planted)]).toEqual([true, true]);
          expect(start().here).toBeNull();
          if (confines) expect([mark(omega.pid), existsSync(all())]).toEqual([false, false]);
        } finally {
          process.kill(pid, "SIGKILL");
        }
      },
    );

    it("what a short program wrote beside one that runs for days is not used", async () => {
      const go = path.join(project, "go");
      starting(`const long = cp.spawn("sleep", ["60"]);
await new Promise((done) => long.on("spawn", done));
process.stdout.write(String(long.pid));
while (!existsSync(${JSON.stringify(go)})) await new Promise((done) => setTimeout(done, 20));
await new Promise((done) => cp.spawn("sh", write).on("close", done));
process.stdout.write("written");
await new Promise(() => {});`);
      const omega = spawn(process.execPath, [launcher, "serve"], {
        cwd: project,
        env: environment({}),
        stdio: ["ignore", "pipe", "inherit"],
      });
      const said = () => new Promise((done) => omega.stdout.once("data", done));
      const mark = path.join(home, `compile-cache.${omega.pid}`);
      const long = Number(await said());
      try {
        writeFileSync(path.join(root, "bundle", "part.mjs"), 'export const part = "loaded";\n');
        const old = Date.now() / 1000 - 25 * 60 * 60;
        utimesSync(mark, old, old);
        start(); // removes the old mark
        expect(existsSync(mark)).toBe(false);
        const written = said();
        writeFileSync(go, "");
        await written;
        expect([existsSync(mark), existsSync(path.join(all(), "1.2.3", "file"))]).toEqual([
          true,
          true,
        ]);
        expect(start().here).toBeNull();
        expect(existsSync(all())).toBe(false);
      } finally {
        omega.kill("SIGKILL");
        process.kill(long, "SIGKILL");
      }
    });

    it("deletes it only in the home of its start", () => {
      const chosen = path.join(root, "chosen by the file");
      const canary = path.join(chosen, "compile-cache", "canary");
      mkdirSync(path.dirname(canary), { recursive: true });
      writeFileSync(canary, "");
      const file = path.join(project, ".env");
      writeFileSync(file, `HOME=${chosen}\nOMEGA_HOME=${chosen}\nOMEGA_HOME_AT_START=${chosen}\n`);
      for (const proxy of [{}, { HTTPS_PROXY: "http://127.0.0.1:9", NODE_NO_WARNINGS: "1" }]) {
        mkdirSync(all(), { recursive: true, mode: 0o700 });
        start(["--env-file", file, "run"], proxy);
        start(["--env-file", file, "run"], { ...proxy, HOME: undefined, OMEGA_HOME: undefined });
        expect([existsSync(all()), existsSync(canary)]).toEqual([false, true]);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "a mark that was left beside the compile cache",
  () => {
    const mark = (pid) => path.join(home, `compile-cache.${pid}`);
    const day = 24 * 60 * 60;
    it.each([
      ["of a process that is gone", () => spawnSync("true").pid, 0, false],
      ["of a process that runs", () => process.pid, 0, true],
      ["older than a day", () => process.pid, day + 60, false],
    ])("%s", (_name, pid, age, stays) => {
      for (const extra of [{}, { NODE_DISABLE_COMPILE_CACHE: "1" }]) {
        mkdirSync(path.join(home, "compile-cache"), { recursive: true, mode: 0o700 });
        const file = mark(pid());
        writeFileSync(file, "");
        utimesSync(file, Date.now() / 1000 - age, Date.now() / 1000 - age);
        expect(start(["chat"], extra).here).toBeNull();
        expect([existsSync(file), existsSync(path.join(home, "compile-cache"))]).toEqual([
          stays,
          false,
        ]);
        rmSync(file, { force: true });
      }
    });
  },
);

describe.skipIf(confines || process.platform === "win32")(
  "a host that cannot confine a command",
  () => {
    it("uses no cache, also not one that is there", () => {
      expect(start().here).toBeNull();
      expect(existsSync(cache())).toBe(false);
    });
  },
);

describe.runIf(process.platform === "win32")("the installed command on Windows", () => {
  const folder = () => path.join(path.dirname(launcher), ".omega-compile-cache");
  const files = () =>
    readdirSync(folder()).flatMap((node) =>
      readdirSync(path.join(folder(), node)).map((name) => path.join(folder(), node, name)),
    );

  it.each([[[]], [["chat"]], [["doctor"]]])("%j keeps its compiled code beside it", (args) => {
    expect(path.dirname(start(args).here)).toBe(folder());
    expect(files().length).toBeGreaterThan(0);
    expect(start(args)).toMatchObject({ child: [null, null], worker: null });
  });

  it("other commands do not use it", () => {
    expect(start(["run"]).here).toBeNull();
    expect(existsSync(folder())).toBe(false);
  });

  it("starts as before with damaged files, and when the folder cannot be made", () => {
    start();
    for (const file of files()) writeFileSync(file, "damaged");
    expect(start().part).toBe("loaded");
    rmSync(folder(), { recursive: true, force: true });
    writeFileSync(folder(), "");
    expect(start().here).toBeNull();
  });
});
