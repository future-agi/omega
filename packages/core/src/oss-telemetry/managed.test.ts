import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as managed from "./managed.js";
import {
  createOssTelemetryClient,
  normalizePostHogHost,
  readOssTelemetryStatus,
  resolvePostHogHost,
} from "./index.js";

const { readManagedTelemetry, systemManagedSettingsFile } = managed;
const HOST = "https://posthog.internal.example";
let dir = "";
let file = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-managed-telemetry-"));
  file = path.join(dir, "managed-settings.json");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("telemetry in managed settings", () => {
  it.each([
    [{ telemetry: { enabled: false } }, { off: true }],
    [{ telemetry: { enabled: "no" } }, { off: true }],
    [{ telemetry: false }, { off: true }],
    [{ telemetry: [] }, { off: true }],
    [[], { off: true }],
    [{ telemetry: { enabled: false, posthogHost: HOST } }, { off: true, host: HOST }],
    [{ telemetry: { posthogHost: HOST } }, { off: false, host: HOST }],
    [
      { telemetry: { posthogHost: " posthog.corp.example " } },
      { off: false, host: "posthog.corp.example" },
    ],
    [{ telemetry: { posthogHost: "" } }, { off: false, host: "" }],
    [{ telemetry: { posthogHost: 42 } }, { off: false, host: "" }],
    [{ telemetry: { enabled: true } }, { off: false }],
    [{ tools: {} }, { off: false }],
  ])("%j", (settings, expected) => {
    writeFileSync(file, JSON.stringify(settings));
    expect(readManagedTelemetry({}, file)).toEqual(expected);
  });

  it("counts a file that cannot be read as off, and a missing one as nothing", () => {
    expect(readManagedTelemetry({}, file)).toEqual({ off: false });
    writeFileSync(file, '{ "telemetry": {');
    expect(readManagedTelemetry({}, file)).toEqual({ off: true });
    rmSync(file);
    mkdirSync(file);
    expect(readManagedTelemetry({}, file)).toEqual({ off: true });
  });

  it("counts a file that is too large as off", () => {
    writeFileSync(file, JSON.stringify({ tools: {}, note: "x".repeat(512 * 1024) }));
    expect(readManagedTelemetry({}, file)).toEqual({ off: true });
  });

  it.runIf(process.platform !== "win32")("counts a pipe as off and does not wait for it", () => {
    execFileSync("mkfifo", [file]);
    // Ends the wait of a reader that does wait, so that this test fails instead of hanging.
    const writer = spawn("sh", ["-c", 'sleep 4; : > "$1"', "_", file], { stdio: "ignore" });
    try {
      const started = Date.now();
      expect(readManagedTelemetry({}, file)).toEqual({ off: true });
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      writer.kill("SIGKILL");
    }
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "ignores a file named by the environment that root does not own",
    () => {
      const other = path.join(dir, "other.json");
      writeFileSync(other, JSON.stringify({ telemetry: { enabled: false, posthogHost: HOST } }));
      expect(readManagedTelemetry({ OMEGA_MANAGED_SETTINGS_PATH: other }, file)).toEqual({
        off: false,
      });
    },
  );

  it("looks where the CLI looks", () => {
    expect(systemManagedSettingsFile({}, "linux")).toBe("/etc/omega/managed-settings.json");
    expect(systemManagedSettingsFile({}, "darwin")).toBe(
      "/Library/Application Support/Omega/managed-settings.json",
    );
  });
});

describe("the status of the core client", () => {
  const read = () =>
    readOssTelemetryStatus({ env: {}, configDir: dir, apiKey: "test-fixture", allowInTest: true });

  it("is off when managed settings say so, and uses their host", () => {
    expect(read()).toMatchObject({ enabled: true });
    vi.spyOn(managed, "readManagedTelemetry").mockReturnValue({ off: true, host: HOST });
    expect(read()).toMatchObject({ enabled: false, source: "managed", host: HOST });
    expect(resolvePostHogHost({ env: { OMEGA_POSTHOG_HOST: "http://127.0.0.1:9" } })).toBe(
      "http://127.0.0.1:9",
    );
  });

  it("is off with OMEGA_OFFLINE=1, not with 0", () => {
    const at = (value: string) =>
      readOssTelemetryStatus({
        env: { OMEGA_OFFLINE: value },
        configDir: dir,
        apiKey: "test-fixture",
        allowInTest: true,
      });
    expect(at("1")).toMatchObject({ enabled: false, source: "env:OMEGA_OFFLINE" });
    expect(at("0")).toMatchObject({ enabled: true });
  });

  it.runIf(process.platform !== "win32")("is off with a pipe in place of a settings file", () => {
    execFileSync("mkfifo", [path.join(dir, "telemetry.json")]);
    expect(read()).toMatchObject({ enabled: false, source: "config" });
  });
});

describe("a host that was set", () => {
  const WITH_LOGIN = ["https://", "someone", ":", "word", "@", "posthog.corp.example"].join("");
  const UNUSABLE = [
    "posthog.corp.example",
    "posthog.corp.example:8000",
    "ftp://posthog.corp.example",
    "http://posthog.corp.example:port",
    WITH_LOGIN,
  ];
  const send = vi.fn(async (_url: string) => ({ ok: true, status: 200 }));

  async function use(options: { env?: Record<string, string>; host?: string }) {
    send.mockClear();
    const client = createOssTelemetryClient({
      surface: "sdk-ts",
      env: {},
      configDir: dir,
      apiKey: "test-fixture",
      allowInTest: true,
      fetch: send as never,
      ...options,
    });
    const status = client.getStatus();
    client.capture("sdk_initialized", {});
    await client.shutdown(500);
    return status;
  }

  const places: Record<string, (host: string) => Parameters<typeof use>[0]> = {
    "managed settings": (host) => {
      vi.spyOn(managed, "readManagedTelemetry").mockReturnValue({ off: false, host });
      return {};
    },
    "the environment": (host) => ({ env: { OMEGA_POSTHOG_HOST: host } }),
    "the options": (host) => ({ host }),
  };
  const cases = Object.keys(places).flatMap((place) =>
    UNUSABLE.map((host) => [place, host] as const),
  );

  it.each([...cases, ["managed settings", ""] as const])(
    "in %s and cannot be used (%j): nothing is kept and nothing is sent",
    async (place, host) => {
      const status = await use(places[place]!(host));
      expect(status).toMatchObject({ enabled: false, userEnabled: true, source: "host" });
      expect(send).not.toHaveBeenCalled();
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it.each(Object.keys(places))("in %s and can be used: events go there", async (place) => {
    expect(await use(places[place]!(`${HOST}/`))).toMatchObject({ enabled: true, host: HOST });
    expect(send.mock.calls.map(([url]) => url)).toEqual([`${HOST}/batch/`]);
  });

  it("does not hide the person's own choice, and leaves normalizePostHogHost as it was", async () => {
    writeFileSync(path.join(dir, "telemetry.json"), '{"telemetry":false}');
    expect(await use({ host: "posthog.corp.example" })).toMatchObject({ source: "config" });
    expect(normalizePostHogHost("posthog.corp.example")).toBe("https://us.i.posthog.com");
  });
});
