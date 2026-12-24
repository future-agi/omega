import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { detectReusableLoginEntries } from "../reusable-login.js";
import { foundLoginOnLaunch, foundLoginRows } from "./found-login-rows.js";
import type { TuiModelOption } from "./types.js";

const openai = (via: NonNullable<TuiModelOption["via"]>): TuiModelOption => ({
  vendor: "openai",
  label: "OpenAI",
  defaultModel: "m",
  configured: via !== "none",
  via,
});

describe("foundLoginRows", () => {
  it("lists nothing before the providers are known", () => {
    expect(foundLoginRows([], ["codex"], [])).toEqual([]);
  });

  it("does not offer a sign-in that would replace what is connected in Omega", () => {
    expect(foundLoginRows([], ["codex", "claude-code"], [openai("connect")])).toEqual([
      "claude-code",
    ]);
    expect(foundLoginRows([], ["codex", "claude-code"], [openai("env")])).toEqual([
      "codex",
      "claude-code",
    ]);
  });

  it("keeps every shown row in its place, also one whose sign-in has gone", () => {
    expect(foundLoginRows(["claude-code"], ["codex"], [openai("none")])).toEqual([
      "claude-code",
      "codex",
    ]);
    expect(foundLoginRows(["codex"], ["codex"], [openai("connect")])).toEqual(["codex"]);
  });
});

describe("foundLoginOnLaunch", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-launch-login-"));
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
    for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "LOCALAPPDATA"]) vi.stubEnv(name, "");
    mkdirSync(path.join(home, "bin"));
    const claude = path.join(home, "bin", process.platform === "win32" ? "claude.cmd" : "claude");
    writeFileSync(claude, "exit 1\n");
    chmodSync(claude, 0o755);
    env = { HOME: home, PATH: path.join(home, "bin"), PATHEXT: ".CMD" };
  });
  afterEach(() => {
    setManagedSettingsSystemPathForTests(undefined);
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("is no for a `claude` program alone, so the login menu still opens by itself", () => {
    expect(detectReusableLoginEntries({ env })).toEqual([
      { vendor: "claude-code", source: "binary-unchecked" },
    ]);
    expect(foundLoginOnLaunch(env)).toBe(false);
  });

  it("is yes for a sign-in file, and no when managed settings refuse that sign-in", () => {
    mkdirSync(path.join(home, ".codex"));
    writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
    expect(foundLoginOnLaunch(env)).toBe(true);
    const policy = path.join(home, "managed.json");
    writeFileSync(policy, JSON.stringify({ auth: { allowedProviders: ["anthropic"] } }));
    setManagedSettingsSystemPathForTests(policy);
    expect(foundLoginOnLaunch(env)).toBe(false);
  });
});
