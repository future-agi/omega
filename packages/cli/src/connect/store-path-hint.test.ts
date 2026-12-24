import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMain } from "../cli-main.js";
import { typableStorePath } from "./store-path-hint.js";

describe("typableStorePath", () => {
  const home = "/srv/people/buildagent2024node18";
  it.each([
    [
      "a home with a short name",
      "/srv/people/ana/.omega/connect.json",
      {},
      "/srv/people/ana/.omega/connect.json",
    ],
    [
      "a home with a long name and digits",
      `${home}/.omega/connect.json`,
      {},
      "~/.omega/connect.json",
    ],
    [
      "a profile",
      `${home}/.omega/profiles/work/connect.json`,
      {},
      "~/.omega/profiles/work/connect.json",
    ],
    [
      "OMEGA_HOME with a long name",
      "/srv/buildagent2024node18/connect.json",
      { OMEGA_HOME: "/srv/buildagent2024node18" },
      '"$OMEGA_HOME"/connect.json',
    ],
    [
      "OMEGA_HOME with a short name",
      "/srv/omega/connect.json",
      { OMEGA_HOME: "/srv/omega" },
      "/srv/omega/connect.json",
    ],
    [
      "a folder with a similar name",
      `${home}/.omega-old/connect.json`,
      {},
      `${home}/.omega-old/connect.json`,
    ],
    [
      "a folder name with a space",
      "/srv/my team/connect.json",
      { OMEGA_HOME: "/srv/my team" },
      "'/srv/my team/connect.json'",
    ],
    ["a folder name with a quote", "/srv/it's/connect.json", {}, "'/srv/it'\\''s/connect.json'"],
  ] as const)("%s", (_name, file, env, shown) => {
    expect(typableStorePath(file, env, home)).toBe(shown);
  });
});

describe("a connect.json that cannot be used names a path that can be typed", () => {
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-buildagent2024-"));
    mkdirSync(path.join(home, ".omega"), { mode: 0o700 });
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  /** What `omega login groq` writes and throws, as the person sees it. */
  async function login(): Promise<string> {
    const saved = [process.stdout.write, process.stderr.write] as const;
    let text = "";
    const record = ((chunk: unknown) => {
      text += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = record;
    process.stderr.write = record;
    try {
      await runMain(["login", "groq", "--api-key", "--key", "gsk_fake_not_a_key"]).catch(
        (error: unknown) => {
          text += String(error);
        },
      );
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return text;
  }
  const save = (text: string, mode: number): void => {
    const file = path.join(home, ".omega", "connect.json");
    writeFileSync(file, text);
    chmodSync(file, mode);
  };

  it("damaged", async () => {
    save('{"version": 1, "cred', 0o600);
    const text = await login();
    expect(text).toContain("Could not read ~/.omega/connect.json: it is not valid JSON.");
    expect(text).not.toContain("[redacted].omega");
  });

  it.skipIf(process.platform === "win32")("damaged and readable by others", async () => {
    save('{"version": 1, "cred', 0o644);
    expect(await login()).toContain("Fix with: `chmod 600 ~/.omega/connect.json`");
  });
});
