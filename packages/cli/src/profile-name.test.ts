import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keyHomeNote, keyHomes } from "./chat/key-homes.js";
import { createProfile, setActiveProfile } from "./chat/profiles.js";
import { droppedProfileName, settleProfileName, withDroppedProfileName } from "./profile-name.js";
import { startStartupProgress, stopStartupProgress } from "./startup-progress.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function settle(args: readonly string[], profile: string | undefined) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-profile-name-"));
  folders.push(root);
  const home = path.join(root, "home");
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: home };
  if (profile !== undefined) env.OMEGA_PROFILE = profile;
  let stderr = "";
  const goesOn = await settleProfileName(args, env, { write: (text: string) => (stderr += text) });
  expect(readdirSync(root)).toEqual([]);
  expect(existsSync(home)).toBe(false);
  return { goesOn, stderr, home, env, left: env.OMEGA_PROFILE };
}

const INVALID = ["my.work", "_x", "my work", "..", "../x", "a/b", "/", "x".repeat(65)];

describe("OMEGA_PROFILE with a name that is no profile name", () => {
  it.each(INVALID)(
    "%s: a command that reads or runs goes on without it and says so once",
    async (name) => {
      for (const command of ["chat", "run", "models list", "sessions list", "serve", "mcp list"]) {
        const { goesOn, stderr, home, left } = await settle(command.split(" "), name);
        expect({ command, goesOn, left }).toEqual({ command, goesOn: true, left: undefined });
        expect(stderr.match(/\n/gu)).toHaveLength(1);
        expect(stderr).toContain(`"${name}" is not a valid profile name`);
        expect(stderr).toContain(`as if it were not set, with the home ${home}.`);
        expect(stderr).toContain("lower-case letters, digits");
      }
    },
  );

  it.each([
    "login --provider openai",
    "login openai --api-key",
    "logout",
    "logout --json",
    "auth login --openai",
    "auth logout --openai",
    "auth SWITCH openai",
    "auth remove openai",
    "auth refresh openai",
    "account login",
    "account logout",
    "provider add openai",
    "providers edit id",
    "providers rotate id",
    "providers remove id",
    "providers rm id",
    "providers default id",
    "mcp login docs",
    "mcp logout docs",
    "hub login",
    "hub logout",
    "gateway connect telegram --bot-token x",
    "gateway disconnect telegram",
    "plugin add ./p",
    "plugins install ./p",
    "plugins enable p",
    "plugins remove p",
    "plugins uninstall p",
    "plugins rm p",
    "setup",
    "setup --provider openai",
    "connect",
    "onboard",
    "onboarding",
  ])("omega %s changes keys, so it is refused", async (command) => {
    const { goesOn, stderr, left } = await settle(command.split(" "), "my.work");
    expect({ goesOn, left }).toEqual({ goesOn: false, left: "my.work" });
    expect(stderr).toContain('Invalid OMEGA_PROFILE value "my.work"');
    expect(stderr).toContain("Fix or unset OMEGA_PROFILE.");
  });

  it.each([
    "auth status",
    "auth status --json",
    "auth list",
    "auth providers",
    "account status",
    "provider",
    "providers list",
    "providers check",
    "mcp add docs",
    "hub search x",
    "gateway status",
    "plugins list",
    "plugins disable p",
    "profiles use work",
    "setup --json",
    "setup --answers a.json --dry-run --check",
  ])("omega %s goes on", async (command) => {
    expect((await settle(command.split(" "), "my.work")).goesOn).toBe(true);
  });

  it("says nothing without the variable, for a valid name, or for help", async () => {
    for (const name of [undefined, "", "  ", "work", "Work", "default", "a_b-1"]) {
      expect(await settle(["logout"], name)).toMatchObject({
        goesOn: true,
        stderr: "",
        left: name,
      });
    }
    for (const command of ["logout --help", "chat --help", "help", "help --all", "--help", "-h"]) {
      expect(await settle(command.split(" "), "../x")).toMatchObject({ goesOn: true, stderr: "" });
    }
  });

  it("ends the line that counts the start before it writes, and only then", async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      writes.push(String(text));
      return true;
    });
    const erase = "\r\u001b[2K";
    try {
      for (const [command, name, stops] of [
        ["chat", "my.work", true],
        ["logout", "my.work", true],
        ["chat", "work", false],
      ] as const) {
        startStartupProgress();
        const before = writes.length;
        await settle([command], name);
        expect(writes.slice(before).includes(erase)).toBe(stops);
        stopStartupProgress();
      }
    } finally {
      stopStartupProgress();
      spy.mockRestore();
    }
  });

  it("stays one line for a name with line breaks or control characters", async () => {
    for (const command of ["chat", "logout"]) {
      const { stderr } = await settle([command], "a\nb\u001b[31m\u2028c");
      expect(stderr).toContain('"a?b?[31m?c"');
      expect(stderr.split("\n")).toHaveLength(2);
    }
  });
});

describe("the home that is named", () => {
  async function withSavedProfile(args: readonly string[], profile: string) {
    const root = mkdtempSync(path.join(tmpdir(), "omega-key-homes-"));
    folders.push(root);
    const home = path.join(root, "home");
    mkdirSync(home);
    createProfile({ name: "work", env: { OMEGA_HOME: home } });
    setActiveProfile({ OMEGA_HOME: home }, "work");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: home, OMEGA_PROFILE: profile };
    let stderr = "";
    await settleProfileName(args, env, { write: (text: string) => (stderr += text) });
    return { stderr, env, home };
  }

  it("is the one whose key is sent, also for a profile saved with omega profiles use", async () => {
    const { stderr, env, home } = await withSavedProfile(["chat"], "my.work");
    const work = path.join(home, "profiles", "work");
    expect(keyHomes(env)).toEqual({ own: work, base: home, profile: "work" });
    const homes = `with the keys in the home ${work} of the profile "work".`;
    expect(stderr).toContain(homes);
    expect(stderr.split("\n")).toHaveLength(2);
    // The chat says the same homes, and names the one that /login and /logout change.
    expect(keyHomeNote("start", keyHomes(env))).toContain(homes);
    for (const what of ["stores", "stored", "deletes", "deleted"] as const) {
      expect(keyHomeNote(what, keyHomes(env))).toContain(
        `the home ${work} of the profile "work", because the profile name "my.work" is not valid.`,
      );
    }
  });

  it("is said by the chat only after a name was dropped", async () => {
    const { env } = await settle(["chat"], "work");
    expect(droppedProfileName()).toBeUndefined();
    expect(keyHomeNote("start", keyHomes(env))).toBeUndefined();
    expect(keyHomeNote("deletes", keyHomes(env))).toBeUndefined();
    expect(withDroppedProfileName(env)).toBe(env);
  });

  it("goes with the name into a new start of the same chat", async () => {
    const { env } = await settle(["chat"], "my.work");
    expect(env.OMEGA_PROFILE).toBeUndefined();
    expect(withDroppedProfileName(env).OMEGA_PROFILE).toBe("my.work");
    expect(withDroppedProfileName({ OMEGA_PROFILE: "work" }).OMEGA_PROFILE).toBe("work");
  });
});
