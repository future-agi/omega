// A host that was set but cannot be used turns telemetry off: nothing goes to the default host instead.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../chat/managed-settings.js";
import { createTelemetryClient } from "./client.js";
import { resolveTelemetryConfig } from "./config.js";
import { telemetryCommand } from "./telemetry-command.js";

const GOOD = "https://posthog.corp.example";
const WITH_LOGIN = ["https://", "someone", ":", "word", "@", "posthog.corp.example"].join("");
const UNUSABLE = [
  "posthog.corp.example",
  "posthog.corp.example:8000",
  "//posthog.corp.example",
  "ftp://posthog.corp.example",
  "https://",
  "http://posthog.corp.example:port",
  WITH_LOGIN,
];

let dir = "";
let home = "";
let env: NodeJS.ProcessEnv = {};
const send = vi.fn(
  async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }),
);
const startSender = vi.fn(async () => true);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-chosen-host-"));
  home = mkdtempSync(path.join(tmpdir(), "omega-chosen-host-home-"));
  env = { HOME: home, OMEGA_HOME: home, OMEGA_POSTHOG_KEY: "test-fixture-public-project-key" };
  setManagedSettingsSystemPathForTests(path.join(dir, "managed-settings.json"));
  send.mockClear();
  startSender.mockClear();
});

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const folder of [dir, home]) rmSync(folder, { recursive: true, force: true });
});

function manage(settings: unknown): void {
  writeFileSync(path.join(dir, "managed-settings.json"), JSON.stringify(settings));
}

async function useAndCrash(): Promise<void> {
  const telemetry = createTelemetryClient({
    env,
    allowInTest: true,
    fetchImpl: send as unknown as typeof fetch,
    spawnDetachedFlush: startSender,
    processIds: { pid: 100, ppid: 99 },
  });
  telemetry.capture("cli_invoked", { subcommand: "chat", exit_code: 1 });
  telemetry.captureCrash("cli_crash", new Error("stop"), { subcommand: "chat" });
  await telemetry.flush();
  await telemetry.flushDetached();
  telemetry.dispose();
}

function expectNothingKeptOrSent(): void {
  expect(readdirSync(home)).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect(startSender).not.toHaveBeenCalled();
}

const reason = () => resolveTelemetryConfig(env, { allowInTest: true }).reason;

describe("a host that cannot be used", () => {
  it.each([...UNUSABLE, "", 42, null, [GOOD]])("%j in managed settings", async (posthogHost) => {
    manage({ telemetry: { posthogHost } });
    expect(reason()).toBe("host_unusable");
    await useAndCrash();
    expectNothingKeptOrSent();
  });

  it.each(UNUSABLE)("%j in OMEGA_POSTHOG_HOST", async (host) => {
    env = { ...env, OMEGA_POSTHOG_HOST: host };
    expect(reason()).toBe("host_unusable");
    await useAndCrash();
    expectNothingKeptOrSent();
  });

  it("is named by the status", async () => {
    manage({ telemetry: { posthogHost: "posthog.corp.example" } });
    const lines: string[] = [];
    const stdout = { write: (text: string) => lines.push(text) > 0 };
    await telemetryCommand(["status"], { stdout, env, allowInTest: true });
    expect(lines.join("")).toMatch(/^Telemetry: OFF \(off because the PostHog host that was set/u);
    expect(lines.join("")).toContain("posthog.corp.example");
  });
});

describe("a host that can be used", () => {
  it.each([
    [GOOD, undefined, `${GOOD}/batch/`],
    [` ${GOOD}/ingest/ `, undefined, `${GOOD}/ingest/batch/`],
    ["posthog.corp.example", "http://127.0.0.1:9", "http://127.0.0.1:9/batch/"],
  ])("managed %j, environment %j: events go to %s", async (posthogHost, fromEnv, url) => {
    manage({ telemetry: { posthogHost } });
    if (fromEnv !== undefined) env = { ...env, OMEGA_POSTHOG_HOST: fromEnv };
    expect(reason()).toBe("enabled");
    await useAndCrash();
    expect(send).toHaveBeenCalled();
    expect(new Set(send.mock.calls.map(([to]) => String(to)))).toEqual(new Set([url]));
  });

  it("is not needed: blank and missing settings leave the default", () => {
    env = { ...env, OMEGA_POSTHOG_HOST: "  " };
    expect(reason()).toBe("enabled");
    manage({ telemetry: { enabled: true } });
    expect(reason()).toBe("enabled");
  });
});

describe("a switch of the wrong kind, or no file, in managed settings", () => {
  it.each([
    { telemetry: false },
    { telemetry: "off" },
    { telemetry: null },
    { telemetry: { enabled: "false" } },
    { telemetry: { enabled: 0 } },
  ])("%j is off", async (settings) => {
    manage(settings);
    expect(reason()).toBe("managed_policy");
    await useAndCrash();
    expectNothingKeptOrSent();
  });

  it.each(process.platform === "win32" ? ["folder"] : ["folder", "pipe"])(
    "a %s in place of the file is off",
    async (kind) => {
      const file = path.join(dir, "managed-settings.json");
      if (kind === "folder") mkdirSync(file);
      else execFileSync("mkfifo", [file]);
      expect(reason()).toBe("managed_policy");
      await useAndCrash();
      expectNothingKeptOrSent();
    },
  );

  it.each([{ telemetry: true }, { telemetry: {} }, {}])("%j is not", (settings) => {
    manage(settings);
    expect(reason()).toBe("enabled");
  });
});
