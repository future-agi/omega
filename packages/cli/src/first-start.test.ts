import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import {
  earlierReleaseEnd,
  firstStartPath,
  noteFirstStart,
  unchangedSinceEarlierRelease,
} from "./first-start.js";

const links = vi.hoisted(() => ({ refused: false }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const linkSync: typeof real.linkSync = (from, to) => {
    if (links.refused) throw Object.assign(new Error("EPERM: no hard links"), { code: "EPERM" });
    real.linkSync(from, to);
  };
  return { ...real, linkSync, default: { ...real, linkSync } };
});
const LATER = 3_600_000;
let root: string;
let env: NodeJS.ProcessEnv;
let home: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "omega-first-start-"));
  home = path.join(root, "home");
  env = { OMEGA_HOME: home };
});
afterEach(() => {
  links.refused = false;
  if (existsSync(home)) chmodSync(home, 0o700);
  rmSync(root, { recursive: true, force: true });
});

/** A home an earlier release made: it is older than this release's program file. */
function usedHome(): void {
  mkdirSync(home, { mode: 0o700 });
}
/** A file with these dates. */
const dates =
  (ctimeMs: number, birthtimeMs: number, dev = 1, mtimeMs = ctimeMs) =>
  () => ({ isFile: () => true, ctimeMs, mtimeMs, birthtimeMs, dev });
const realHome = (): string => realpathSync.native(home);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("the first start of this release", () => {
  it("is written once and no later start moves it", () => {
    usedHome();
    const first = Date.now();
    noteFirstStart(env, { now: first, installedAt: first + LATER });
    expect(earlierReleaseEnd(env)).toBe(first);
    noteFirstStart(env, { now: first + 5_000, installedAt: first + LATER });
    expect(earlierReleaseEnd(env, first + LATER)).toBe(first);
    expect(readdirSync(home)).toEqual(["first-start.json"]);
  });

  it("is not known for a home this release made, and stays so", () => {
    usedHome();
    noteFirstStart(env, { installedAt: Date.now() - LATER });
    expect(existsSync(firstStartPath(env))).toBe(true);
    expect(earlierReleaseEnd(env)).toBeUndefined();
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(earlierReleaseEnd(env)).toBeUndefined();
  });

  /** The line a chat turn leaves in the home. */
  const chat = (at: string[] = [], line: object = {}): void => {
    const folder = path.join(home, ...at, "trajectories");
    mkdirSync(folder, { recursive: true });
    const turn = { id: "t", workspace: "/p", timestamp: "2026-12-01T00:00:00.000Z", ...line };
    writeFileSync(path.join(folder, "trajectories.jsonl"), `{ cut\n${JSON.stringify(turn)}\n`);
  };
  /** The program was there before the home: it was copied to this computer, or mounted in a container. */
  const start = (): void => noteFirstStart(env, { installedAt: Date.now() - LATER });

  it("is known for a home that is younger than this program and holds a chat of before", () => {
    chat();
    start();
    expect(earlierReleaseEnd(env)).toBeTypeOf("number");
  });

  it("is known from a chat of a profile", () => {
    chat(["profiles", "work"]);
    start();
    expect(earlierReleaseEnd(env)).toBeTypeOf("number");
  });

  it.each<[string, () => void]>([
    [
      "what other commands leave",
      () => {
        usedHome();
        for (const name of ["telemetry.json", "connect.json", "chat-input-history.jsonl"])
          writeFileSync(path.join(home, name), "{}\n");
        mkdirSync(path.join(home, "trajectories"));
      },
    ],
    ["a line that lies in the future", () => chat([], { timestamp: "2999-01-01T00:00:00.000Z" })],
    ["a line without a time", () => chat([], { timestamp: "soon" })],
    ["a line that is no chat turn", () => chat([], { workspace: 1 })],
    [
      "a chat that a link brings in from elsewhere",
      () => {
        chat();
        renameSync(path.join(home, "trajectories"), path.join(root, "project"));
        symlinkSync(path.join(root, "project"), path.join(home, "trajectories"), "junction");
      },
    ],
  ])("is not known from %s", (_name, fill) => {
    fill();
    start();
    expect(existsSync(firstStartPath(env))).toBe(true);
    expect(earlierReleaseEnd(env)).toBeUndefined();
  });

  it("is written once on a disk without hard links too", () => {
    links.refused = true;
    usedHome();
    start();
    chat();
    start();
    expect(earlierReleaseEnd(env)).toBeUndefined();
    expect(readdirSync(home).sort()).toEqual(["first-start.json", "trajectories"]);
  });

  it("keeps the time of the start, whatever time the chats have", () => {
    chat();
    const now = Date.now();
    noteFirstStart(env, { now, installedAt: now - LATER });
    expect(earlierReleaseEnd(env)).toBe(now);
  });

  it("is written before the first chat turn of this release, so that one is never an earlier release's", async () => {
    const turn = { goal: "g", model: "m", workspace: root, status: "completed" as const };
    for (const storePath of [undefined, path.join(root, "link", "trajectories.jsonl")]) {
      noteFirstStart(env); // no home yet
      if (storePath !== undefined) {
        mkdirSync(path.join(home, "trajectories"), { recursive: true });
        symlinkSync(path.join(home, "trajectories"), path.dirname(storePath), "junction");
      }
      const store = {
        env,
        workspaceRoot: root,
        autoDetect: false,
        ...(storePath === undefined ? {} : { storePath }),
      };
      await createTrajectDbBridge(store).recordTurn(turn);
      expect(readFileSync(path.join(home, "trajectories", "trajectories.jsonl"), "utf8")).toContain(
        '"goal":"g"',
      );
      // The program is killed here: nothing it does at its end runs. This is the next start.
      expect(JSON.parse(readFileSync(firstStartPath(env), "utf8"))).toMatchObject({
        earlierHome: false,
      });
      start();
      expect(earlierReleaseEnd(env)).toBeUndefined();
      rmSync(home, { recursive: true });
    }
  });

  it("is not written for a chat that is kept outside the home", async () => {
    mkdirSync(home);
    const turn = { goal: "g", model: "m", workspace: root, status: "completed" as const };
    const storePath = path.join(root, "elsewhere", "trajectories.jsonl");
    const store = { env, workspaceRoot: root, autoDetect: false, storePath };
    await createTrajectDbBridge(store).recordTurn(turn);
    expect(existsSync(storePath)).toBe(true);
    expect(readdirSync(home)).toEqual([]);
  });

  it("does not create a home", () => {
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(existsSync(home)).toBe(false);
    expect(earlierReleaseEnd(env)).toBeUndefined();
  });

  it("a home that this process makes is never an earlier release's, also after an update", () => {
    noteFirstStart(env);
    usedHome();
    // The next start is a later release's.
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(existsSync(firstStartPath(env))).toBe(true);
    expect(earlierReleaseEnd(env)).toBeUndefined();
  });

  it("and the program writes that by itself when it ends", async () => {
    const module = fileURLToPath(new URL("./first-start.ts", import.meta.url));
    const script = `const { noteFirstStart } = await import(${JSON.stringify(pathToFileURL(module).href)});
      noteFirstStart(process.env); (await import("node:fs")).mkdirSync(process.env.OMEGA_HOME);`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { env: { ...process.env, ...env }, cwd: path.dirname(module), stdio: "ignore" },
    );
    expect(await new Promise((resolve) => child.on("exit", resolve))).toBe(0);
    expect(JSON.parse(readFileSync(firstStartPath(env), "utf8"))).toMatchObject({
      earlierHome: false,
    });
  }, 60_000);

  it("is one record for every profile", () => {
    usedHome();
    noteFirstStart({ ...env, OMEGA_PROFILE: "work" }, { installedAt: Date.now() + LATER });
    expect(earlierReleaseEnd(env)).toBeTypeOf("number");
    expect(firstStartPath({ ...env, OMEGA_PROFILE: "work" })).toBe(firstStartPath(env));
  });

  it.each([
    ["damaged", "{"],
    ["empty", ""],
    [
      "another version",
      JSON.stringify({ version: 2, at: "2026-01-01T00:00:00Z", earlierHome: true }),
    ],
    ["no time", JSON.stringify({ version: 1, earlierHome: true })],
    ["not an object", "null"],
  ])("is not known when the record is %s, and the record is left alone", (_name, text) => {
    usedHome();
    writeFileSync(firstStartPath(env), text);
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    expect(earlierReleaseEnd(env)).toBeUndefined();
    expect(readFileSync(firstStartPath(env), "utf8")).toBe(text);
  });

  it("is not known while the record lies in the future", () => {
    usedHome();
    const now = Date.now();
    noteFirstStart(env, { now: now + LATER, installedAt: now + LATER });
    expect(earlierReleaseEnd(env, now)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is not known, and nothing fails, when the home cannot be written",
    () => {
      usedHome();
      chmodSync(home, 0o500);
      noteFirstStart(env, { installedAt: Date.now() + LATER });
      expect(readdirSync(home)).toEqual([]);
      expect(earlierReleaseEnd(env)).toBeUndefined();
    },
  );

  it("is one whole record when many processes start together", async () => {
    usedHome();
    const module = fileURLToPath(new URL("./first-start.ts", import.meta.url));
    const script = `const m = await import(${JSON.stringify(pathToFileURL(module).href)}); m.noteFirstStart(process.env, { installedAt: Date.now() + ${LATER} }); process.stdout.write(String(m.earlierReleaseEnd(process.env, Date.now() + ${LATER})));`;
    const answers = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          new Promise<string>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              ["--import", "tsx", "--input-type=module", "-e", script],
              { env: { ...process.env, ...env }, cwd: path.dirname(module) },
            );
            let out = "";
            child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
            child.on("error", reject);
            child.on("close", () => resolve(out));
          }),
      ),
    );
    expect(new Set(answers).size).toBe(1);
    expect(Number(answers[0])).toBe(earlierReleaseEnd(env));
    expect(readdirSync(home)).toEqual(["first-start.json"]);
  }, 60_000);
});

describe("a file from before that start", () => {
  it("counts only when the system's own change time is older", async () => {
    usedHome();
    const before = path.join(root, "before");
    writeFileSync(before, "x");
    await wait(30);
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    await wait(30);
    const after = path.join(root, "after");
    writeFileSync(after, "x");
    utimesSync(after, new Date(0), new Date(0)); // an archive brings its own modification time
    expect(unchangedSinceEarlierRelease(before, env)).toBe(true);
    expect(unchangedSinceEarlierRelease(after, env)).toBe(false);
    expect(unchangedSinceEarlierRelease(path.join(root, "absent"), env)).toBe(false);
    if (process.platform !== "win32") {
      const link = path.join(root, "link");
      symlinkSync(before, link);
      expect(unchangedSinceEarlierRelease(link, env)).toBe(false);
    }
    utimesSync(before, new Date(0), new Date(0)); // giving it an old date is a change too
    expect(unchangedSinceEarlierRelease(before, env)).toBe(false);
  });

  it("does not count where the file system keeps no change time", () => {
    usedHome();
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    for (const none of [0, -11_644_473_600_000, Number.NaN])
      expect(unchangedSinceEarlierRelease(home, env, dates(none, 1.5))).toBe(false);
  });

  it("does not count when it was written since, though the change time is old, as on FAT and exFAT", () => {
    usedHome();
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    const before = Date.now() - LATER;
    const written = (mtimeMs: number) =>
      unchangedSinceEarlierRelease(home, env, dates(before, before, 1, mtimeMs));
    expect(written(before)).toBe(true);
    expect(written(before + 2 * LATER)).toBe(false);
  });

  it("on Windows it was also created before, and on a disk that keeps a change time", () => {
    usedHome();
    noteFirstStart(env, { installedAt: Date.now() + LATER });
    const before = Date.now() - LATER + 0.4567;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const counts = (ctimeMs: number, birthtimeMs: number) =>
        unchangedSinceEarlierRelease(home, env, dates(ctimeMs, birthtimeMs));
      expect(counts(before, before)).toBe(true);
      expect(counts(before, before + 2 * LATER)).toBe(false); // a copy brings its source's change time
      expect(counts(1_240_428_288_000, 1_798_008_407_260)).toBe(false); // as FAT and exFAT report every file
      const newFolder = (at: string) =>
        dates(before, at === realHome() ? before : before + 2 * LATER)();
      expect(unchangedSinceEarlierRelease(home, env, newFolder)).toBe(false); // a copy that keeps the dates of a file lies in a new folder
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  describe("in a project", () => {
    const old = Date.now() - 2 * LATER + 0.4567;
    let key: string;
    /** The dates and the disk of the key and of its folder; the home is on disk 1. */
    const on = (keyDates: ReturnType<typeof dates>, folderDates = keyDates) =>
      unchangedSinceEarlierRelease(key, env, (at) =>
        path.basename(at) === "memory.json.key"
          ? keyDates()
          : at === realHome()
            ? dates(old, old, 1)()
            : folderDates(),
      );
    /** The line that a chat of an earlier release left in the home. */
    const workedIn = (folder: string, at = new Date(old).toISOString()): void => {
      mkdirSync(path.join(home, "trajectories"), { recursive: true });
      const text = JSON.stringify({ workspace: realpathSync.native(folder), timestamp: at });
      writeFileSync(path.join(home, "trajectories", "trajectories.jsonl"), `${text}\n`);
    };
    beforeEach(() => {
      usedHome();
      noteFirstStart(env, { installedAt: Date.now() + LATER });
      key = path.join(root, "project", ".omega", "memory.json.key");
      mkdirSync(path.dirname(key), { recursive: true });
      writeFileSync(key, "k");
    });
    it("on the disk of the home it counts by its dates and those of its folder", () => {
      expect(on(dates(old, old))).toBe(true);
      expect(on(dates(old, old), dates(old, Date.now() + LATER))).toBe(false);
    });
    it("on another disk it counts only when the person worked there before", () => {
      const attached = dates(old, old, 2);
      expect(on(attached)).toBe(false);
      workedIn(root);
      expect(on(attached)).toBe(false);
      workedIn(path.join(root, "project"), new Date().toISOString());
      expect(on(attached)).toBe(false);
      workedIn(path.join(root, "project"));
      expect(on(attached)).toBe(true);
      // Having worked there does not make a new key an old one.
      expect(on(dates(Date.now() + LATER, old, 2), attached)).toBe(false);
      expect(on(attached, dates(old, Date.now() + LATER, 2))).toBe(false);
      writeFileSync(firstStartPath(env), "{");
      expect(on(attached)).toBe(false);
    });
    it.skipIf(process.platform === "win32")(
      "it is the project the file really lies in, not one with a link to it",
      () => {
        const other = path.join(root, "other");
        mkdirSync(other);
        symlinkSync(path.dirname(key), path.join(other, ".omega"));
        const seen = path.join(other, ".omega", "memory.json.key");
        const attached = () => dates(old, old, 2)();
        const counts = () =>
          unchangedSinceEarlierRelease(seen, env, (at) =>
            at === realHome() ? dates(old, old, 1)() : attached(),
          );
        workedIn(other);
        expect(counts()).toBe(false);
        workedIn(path.join(root, "project"));
        expect(counts()).toBe(true);
      },
    );
    it.skipIf(process.platform === "win32")(
      "counts where the file system keeps no creation time",
      () => {
        expect(on(dates(old, 0))).toBe(true);
      },
    );
  });
  it("never counts without a known start", () => {
    usedHome();
    const file = path.join(root, "file");
    writeFileSync(file, "x");
    expect(unchangedSinceEarlierRelease(file, env)).toBe(false);
  });
});
