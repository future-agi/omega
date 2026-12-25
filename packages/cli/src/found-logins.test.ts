import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { persistOnboardingDismissal } from "./chat/onboarding-persistence.js";
import { runDoctorCommand } from "./doctor/doctor-command.js";
import { foundLoginWelcome } from "./found-logins.js";

describe("a sign-in of another tool that Omega has not used yet", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    writeFileSync(path.join(home, file), text);
  };
  const doctor = async (args: readonly string[]): Promise<string> => {
    let out = "";
    await runDoctorCommand(args, {
      env,
      workspace: home,
      stdout: {
        write: (text: string) => {
          out += text;
          return true;
        },
      },
    });
    return out;
  };

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-found-"));
    env = { HOME: home, OMEGA_HOME: path.join(home, ".omega"), PATH: "" };
  });
  afterEach(() => {
    setManagedSettingsSystemPathForTests(undefined);
    rmSync(home, { recursive: true, force: true });
  });

  it("is named by bare omega with the one step left, by its kind only", () => {
    expect(foundLoginWelcome(env, home)).toBeUndefined();
    put(
      ".codex/auth.json",
      JSON.stringify({ email: "person@example.com", tokens: { access_token: "fixture-only" } }),
    );
    put(".claude/.credentials.json", JSON.stringify({ account: "person@example.com" }));
    const text = foundLoginWelcome(env, home) ?? "";
    expect(text).toContain(
      "Found on this machine, not used yet: ChatGPT (Codex), Anthropic Claude Code\n",
    );
    expect(text).toContain("  1.  omega chat ");
    expect(text).toContain("  omega migrate ");
    expect(text).not.toMatch(/example\.com|fixture-only/);
  });

  it("is not a `claude` program without a sign-in file, and not one that managed settings refuse", async () => {
    put("bin/claude", "exit 1\n");
    chmodSync(path.join(home, "bin/claude"), 0o755);
    env = { ...env, PATH: path.join(home, "bin") };
    expect(foundLoginWelcome(env, home)).toBeUndefined();
    expect(await doctor([])).not.toContain("found on this machine");
    put(".codex/auth.json", "{}");
    expect(foundLoginWelcome(env, home)).toContain("not used yet: ChatGPT (Codex)\n");
    put("managed.json", JSON.stringify({ auth: { allowedProviders: ["anthropic"] } }));
    setManagedSettingsSystemPathForTests(path.join(home, "managed.json"));
    expect(foundLoginWelcome(env, home)).toBeUndefined();
    expect(await doctor([])).not.toContain("found on this machine");
  });

  it("leaves bare omega as it was once anything is connected, or setup was closed in this folder", () => {
    put(".codex/auth.json", "{}");
    expect(foundLoginWelcome({ ...env, GROQ_API_KEY: "fixture-only" }, home)).toBeUndefined();
    put(".omega/connect.json", JSON.stringify({ credentials: { groq: {} } }));
    expect(foundLoginWelcome(env, home)).toBeUndefined();
    put(".omega/connect.json", "not json");
    expect(foundLoginWelcome(env, home)).toBeUndefined();
    put(".omega/connect.json", JSON.stringify({ credentials: {} }));
    expect(foundLoginWelcome(env, home)).toBeDefined();
    persistOnboardingDismissal({ workspaceRoot: home });
    expect(foundLoginWelcome(env, home)).toBeUndefined();
  });

  it("gets its own line in omega doctor; the row above it and --json stay as they were", async () => {
    const row = "    ▲ AI connection · none connected · fix: omega login";
    const before = await doctor([]);
    expect(before).not.toContain("found on this machine");
    const jsonBefore = await doctor(["--json"]);
    put(".codex/auth.json", JSON.stringify({ email: "person@example.com" }));
    const lines = (await doctor([])).split("\n");
    expect(lines[lines.indexOf(row) + 1]).toBe(
      "      found on this machine, not used yet: ChatGPT (Codex) · omega chat or omega login can use it",
    );
    expect(lines.filter((line) => !line.includes("found on this machine"))).toEqual(
      before.split("\n"),
    );
    expect(lines.join("\n")).not.toContain("example.com");
    expect(await doctor(["--json"])).toBe(jsonBefore);
  });
});
