// What stands in place of the managed settings file: only what an administrator put there locks down.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { runMain } from "../cli-main.js";
import { modelRefusal } from "../model-policy.js";
import { loadManagedSettings, setManagedSettingsSystemPathForTests } from "./managed-settings.js";

const POLICY = JSON.stringify({ tools: { deny: ["terminal_exec"] } });
const NO_SETTINGS = { active: false, settings: {}, errors: [] };
const posix = process.platform !== "win32";
/** Whoever runs this test stands in for the administrator, or for somebody else. */
const me = process.getuid?.() ?? 0;
let dir = "";
let file = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-managed-no-file-"));
  file = path.join(dir, "managed-settings.json");
  setManagedSettingsSystemPathForTests(file, me);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

/** The settings a file that is not valid JSON leads to: everything locked down. */
function lockedDown() {
  const other = path.join(dir, "damaged.json");
  writeFileSync(other, "{");
  setManagedSettingsSystemPathForTests(other);
  const { settings } = loadManagedSettings({});
  setManagedSettingsSystemPathForTests(file, me);
  return settings;
}

const words = (what: string, where = file): string =>
  `Failed to load managed settings at "${where}": it is a ${what}, where the settings file belongs; an administrator must put the file in its place, or remove it if no managed settings are wanted`;

function expectLockedDown(what: string): void {
  const loaded = loadManagedSettings({});
  expect(loaded).toMatchObject({ active: true, failClosed: true, sourcePath: file });
  expect(loaded.settings).toEqual(lockedDown());
  expect(loaded.errors).toEqual([words(what)]);
}

async function startChat(): Promise<{ readonly code: number; readonly output: string }> {
  let output = "";
  const write = (text: string): boolean => {
    output += text;
    return true;
  };
  const code = await chatCommand(["--no-tui", "--model", "echo-test", "hi"], {
    env: { ...process.env, HOME: dir, OMEGA_HOME: path.join(dir, ".omega") },
    workspace: dir,
    stdout: { write },
    stderr: { write },
  });
  return { code, output };
}

describe.runIf(posix)("put by an administrator in place of the managed settings file", () => {
  it("a folder locks everything down, and the chat does not start", async () => {
    mkdirSync(file);
    expectLockedDown("folder");
    const { code, output } = await startChat();
    expect(code).toBe(2);
    expect(output).toContain(words("folder"));
    expect(modelRefusal({}, "gpt-4.1", "openai")).toBe(
      `Model "gpt-4.1" is blocked because managed settings failed closed. ${words("folder")}.`,
    );
  });

  it("a folder leaves --version and --help as they are", async () => {
    mkdirSync(file);
    vi.stubEnv("HOME", dir);
    vi.stubEnv("OMEGA_HOME", path.join(dir, ".omega"));
    let printed = "";
    const take = ((chunk: unknown) => {
      printed += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    vi.spyOn(process.stdout, "write").mockImplementation(take);
    vi.spyOn(process.stderr, "write").mockImplementation(take);
    for (const [flag, shows] of [
      ["--version", /\d+\.\d+\.\d+/u],
      ["--help", /omega chat/u],
    ] as const) {
      printed = "";
      process.exitCode = undefined;
      await runMain([flag]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(printed).toMatch(shows);
    }
  });

  it("a pipe locks everything down at once", () => {
    execFileSync("mkfifo", [file]);
    // Ends the wait of a reader that does wait, so that this test fails instead of hanging.
    const writer = spawn("sh", ["-c", 'sleep 4; : > "$1"', "_", file], { stdio: "ignore" });
    try {
      const started = Date.now();
      expectLockedDown("pipe");
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      writer.kill("SIGKILL");
    }
  });

  it("a link to a folder locks everything down", () => {
    mkdirSync(path.join(dir, "folder"));
    symlinkSync(path.join(dir, "folder"), file);
    expectLockedDown("folder");
  });

  // Root owns "/", and nobody else can write to it.
  it("a folder at the path the environment names locks everything down", () => {
    for (const name of ["OMEGA_MANAGED_SETTINGS_PATH", "OMEGA_MANAGED_POLICY_CACHE_PATH"]) {
      expect(loadManagedSettings({ [name]: "/" })).toMatchObject({
        failClosed: true,
        errors: [
          `${words("folder", "/")}; or correct or unset the environment variable that names this path`,
        ],
      });
    }
  });

  // Root owns both devices. A container mounts the null device over a file to take the file away.
  it("a device locks everything down, but the null device means that no file is there", () => {
    setManagedSettingsSystemPathForTests("/dev/zero");
    expect(loadManagedSettings({}).failClosed).toBe(true);
    setManagedSettingsSystemPathForTests("/dev/null");
    expect(loadManagedSettings({})).toEqual(NO_SETTINGS);
  });
});

describe.runIf(posix)("put by anyone else in place of the managed settings file", () => {
  beforeEach(() => {
    setManagedSettingsSystemPathForTests(file, me + 1);
  });

  it("a folder or a pipe locks nobody out", () => {
    mkdirSync(file);
    expect(loadManagedSettings({})).toEqual(NO_SETTINGS);
    rmSync(file, { recursive: true });
    execFileSync("mkfifo", [file]);
    expect(loadManagedSettings({})).toEqual(NO_SETTINGS);
  });

  it.runIf(me !== 0)("a link to an administrator's folder locks nobody out", () => {
    setManagedSettingsSystemPathForTests(file);
    symlinkSync("/", file);
    expect(loadManagedSettings({})).toEqual(NO_SETTINGS);
  });

  it.runIf(me !== 0)("an administrator's link to somebody else's folder locks nobody out", () => {
    setManagedSettingsSystemPathForTests(file, me);
    symlinkSync("/", file);
    expect(loadManagedSettings({})).toEqual(NO_SETTINGS);
  });

  it.runIf(me !== 0)("a folder at the path the environment names is ignored", () => {
    const named = path.join(dir, "named");
    mkdirSync(named);
    expect(loadManagedSettings({ OMEGA_MANAGED_SETTINGS_PATH: named })).toEqual(NO_SETTINGS);
  });

  it.runIf(posix && statSync("/tmp", { throwIfNoEntry: false })?.uid === 0)(
    "a folder that everybody can write to is ignored at the path the environment names",
    () => {
      expect(loadManagedSettings({ OMEGA_MANAGED_SETTINGS_PATH: "/tmp" })).toEqual(NO_SETTINGS);
    },
  );
});

describe("as before", () => {
  it("nothing there means that no managed settings apply", () => {
    expect(loadManagedSettings({})).toEqual(NO_SETTINGS);
  });

  it("on Windows, where the owner is not known, a folder is no managed settings", () => {
    mkdirSync(file);
    expect(loadManagedSettings({}, "win32")).toEqual(NO_SETTINGS);
  });

  it.runIf(posix)("a link to a file is read as that file", () => {
    writeFileSync(path.join(dir, "real.json"), POLICY);
    symlinkSync(path.join(dir, "real.json"), file);
    const loaded = loadManagedSettings({});
    expect(loaded).toMatchObject({ active: true, sourcePath: file, errors: [] });
    expect(loaded.failClosed).toBeUndefined();
    expect(loaded.settings.tools?.deny).toEqual(["terminal_exec"]);
  });
});
