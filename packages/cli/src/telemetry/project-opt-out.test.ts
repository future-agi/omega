// `"telemetry": false` in a project, and a switch turned off while Omega runs: nothing is written and nothing is sent.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelemetryClient } from "./client.js";
import { resolveTelemetryConfig, setTelemetryEnabled } from "./config.js";

let home = "";
let project = "";
let env: NodeJS.ProcessEnv = {};
const send = vi.fn(async () => new Response("{}", { status: 200 }));
const startSender = vi.fn(async () => true);

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-opt-out-home-"));
  project = mkdtempSync(path.join(tmpdir(), "omega-opt-out-project-"));
  mkdirSync(path.join(project, ".omega"));
  writeFileSync(
    path.join(project, ".omega", "chat.config.json"),
    JSON.stringify({ telemetry: false }),
  );
  env = {
    HOME: home,
    OMEGA_HOME: home,
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    OMEGA_POSTHOG_HOST: "http://127.0.0.1:9",
  };
  send.mockClear();
  startSender.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of [home, project]) rmSync(dir, { recursive: true, force: true });
});

function client(workspaceRoot?: string) {
  return createTelemetryClient({
    env,
    allowInTest: true,
    fetchImpl: send as unknown as typeof fetch,
    spawnDetachedFlush: startSender,
    processIds: { pid: 100, ppid: 99 },
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
  });
}

async function useAndCrash(telemetry: ReturnType<typeof client>): Promise<void> {
  telemetry.capture("cli_invoked", { subcommand: "chat", exit_code: 1 });
  telemetry.captureCrash("cli_crash", new Error("stop"), { subcommand: "chat" });
  await telemetry.flushDetached();
  await telemetry.flush();
  telemetry.dispose();
}

describe("telemetry turned off by the project", () => {
  it("writes and sends nothing when the project is named at the start", async () => {
    await useAndCrash(client(project));
    expect(readdirSync(home)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(startSender).not.toHaveBeenCalled();
  });

  it("drops what was kept in memory when the project becomes known later", async () => {
    const telemetry = client();
    expect(telemetry.isEnabled()).toBe(true);
    telemetry.addWorkspaceRoot(project);
    await useAndCrash(telemetry);
    expect(readdirSync(home)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(startSender).not.toHaveBeenCalled();
  });

  it("looks in the folder the command runs in when no project is named", () => {
    expect(resolveTelemetryConfig(env, { allowInTest: true }).reason).toBe("enabled");
    vi.spyOn(process, "cwd").mockReturnValue(project);
    expect(resolveTelemetryConfig(env, { allowInTest: true }).reason).toBe("config_opt_out");
  });
});

describe("telemetry turned off while Omega runs", () => {
  it("keeps and sends nothing from then on, a crash included", async () => {
    const telemetry = client();
    expect(telemetry.isEnabled()).toBe(true);
    // As `omega telemetry off` in another terminal: this process is not told.
    writeFileSync(path.join(home, "telemetry.json"), JSON.stringify({ enabled: false }));
    await useAndCrash(telemetry);
    expect(readdirSync(home)).toEqual(["telemetry.json"]);
    expect(send).not.toHaveBeenCalled();
    expect(startSender).not.toHaveBeenCalled();
    expect(setTelemetryEnabled(false, env).enabled).toBe(false);
  });
});

describe("a settings file that is there but cannot be read counts as off", () => {
  const PROJECT = "project";
  const files = ["telemetry.json", "config.json", PROJECT] as const;
  const damages: Readonly<Record<string, (file: string) => void>> = {
    "broken JSON": (file) => writeFileSync(file, '{ "telemetry": fal'),
    "an empty file": (file) => writeFileSync(file, ""),
    "JSON that is no object": (file) => writeFileSync(file, "[]"),
    "a folder in its place": (file) => mkdirSync(file),
    "a pipe in its place": (file) => execFileSync("mkfifo", [file]),
    "no permission to read": (file) => {
      writeFileSync(file, "{}");
      chmodSync(file, 0o000);
    },
    "no permission to look into its folder": (file) => {
      writeFileSync(file, "{}");
      chmodSync(path.dirname(file), 0o000);
    },
  };
  // Root reads everything, and Windows has no such modes and no such pipes.
  const modes = process.platform !== "win32" && process.getuid?.() !== 0;
  const cases = files.flatMap((file) =>
    Object.keys(damages)
      .filter((damage) => modes || !damage.startsWith("no permission"))
      .filter((damage) => process.platform !== "win32" || !damage.startsWith("a pipe"))
      .map((damage) => [file, damage] as const),
  );

  function place(file: string): string {
    const target = path.join(project, ".omega", "chat.config.json");
    rmSync(target);
    return file === PROJECT ? target : path.join(home, file);
  }

  it.each(cases)("%s: %s", async (file, damage) => {
    const target = place(file);
    damages[damage]?.(target);
    const telemetry = client(project);
    try {
      expect(
        resolveTelemetryConfig(env, { allowInTest: true, workspaceRoot: project }),
      ).toMatchObject({
        enabled: false,
        reason: "config_unreadable",
      });
      await useAndCrash(telemetry);
    } finally {
      chmodSync(path.dirname(target), 0o700);
    }
    expect(readdirSync(home)).toEqual(file === PROJECT ? [] : [file]);
    expect(send).not.toHaveBeenCalled();
    expect(startSender).not.toHaveBeenCalled();
  });

  it("does not count a missing file, or a missing folder, as one", () => {
    place(PROJECT);
    const nowhere = path.join(home, "not-there");
    for (const workspaceRoot of [project, nowhere]) {
      expect(resolveTelemetryConfig(env, { allowInTest: true, workspaceRoot }).reason).toBe(
        "enabled",
      );
    }
  });

  it("is repaired by the person's own choice", () => {
    writeFileSync(path.join(home, "telemetry.json"), "{ broken");
    setTelemetryEnabled(true, env);
    expect(resolveTelemetryConfig(env, { allowInTest: true }).reason).toBe("enabled");
    expect(JSON.parse(readFileSync(path.join(home, "telemetry.json"), "utf8"))).toMatchObject({
      enabled: true,
    });
  });
});

describe("where the switch may stand", () => {
  it.each([
    [{ telemetry: false }],
    [{ chat: { telemetry: false } }],
    [{ telemetry: true, chat: { telemetry: false } }],
    [{ telemetry: false, _configVersion: 1 }],
    [{ telemetry: "false" }],
    [{ telemetry: 0 }],
  ])("%j is off", (settings) => {
    writeFileSync(path.join(project, ".omega", "chat.config.json"), JSON.stringify(settings));
    const options = { allowInTest: true, workspaceRoot: project };
    expect(resolveTelemetryConfig(env, options).reason).toBe("config_opt_out");
  });

  it.each([[{}], [{ telemetry: true }], [{ chat: { backend: "echo" } }]])(
    "%j is not",
    (settings) => {
      writeFileSync(path.join(project, ".omega", "chat.config.json"), JSON.stringify(settings));
      const options = { allowInTest: true, workspaceRoot: project };
      expect(resolveTelemetryConfig(env, options).reason).toBe("enabled");
    },
  );
});
