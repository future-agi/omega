import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  maybeConsumeFirstRunTelemetryNotice,
  resolveTelemetryConfig,
  telemetryNoticeIsDue,
} from "./config.js";
import { postTelemetryBatch } from "./detached-flush.js";
import {
  createTelemetryClient,
  loadTelemetryQueue,
  type QueuedTelemetryEvent,
  runTelemetryFlushChild,
} from "./index.js";

let home = "";
let env: NodeJS.ProcessEnv = {};
const batches: QueuedTelemetryEvent[][] = [];
const posthog = vi.fn(async (_url: unknown, init?: RequestInit) => {
  batches.push((JSON.parse(String(init?.body)) as { batch: QueuedTelemetryEvent[] }).batch);
  return new Response("{}", { status: 200 });
});
const startFlusher = vi.fn(async () => true);
const asked = { allowInTest: true };
const client = (processIds = { pid: 100, ppid: 99 }) =>
  createTelemetryClient({
    env,
    allowInTest: true,
    fetchImpl: posthog as unknown as typeof fetch,
    spawnDetachedFlush: startFlusher,
    processIds,
  });
const codes = (): unknown[] =>
  batches
    .flat()
    .map((event) => event.properties["exit_code"])
    .filter((code) => code !== undefined);
const real = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-tel-notice-"));
  env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    OMEGA_POSTHOG_HOST: "http://127.0.0.1:9",
  };
  batches.length = 0;
  vi.clearAllMocks();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("a home whose person has not been told that usage data is sent", () => {
  it("sends nothing on any way out: a full batch, a flush, the exit, a crash, the program's own sender", async () => {
    for (const ids of [undefined, { pid: 1, ppid: 0 }]) {
      const telemetry = client(ids);
      expect(telemetry.isEnabled()).toBe(true);
      for (let code = 0; code < 120; code++)
        telemetry.capture("cli_invoked", { subcommand: "chat", exit_code: code });
      telemetry.captureCrash("cli_crash", new Error("stop"), { subcommand: "chat" });
      await real(50);
      expect(await telemetry.flush()).toBe(false);
      expect(await telemetry.flushDetached()).toBe(false);
      telemetry.dispose();
    }
    expect(loadTelemetryQueue(env).length).toBeGreaterThan(0); // the crashes wait
    expect(
      await runTelemetryFlushChild({
        env,
        allowInTest: true,
        fetchImpl: posthog as unknown as typeof fetch,
      }),
    ).toBe(0);
    expect(loadTelemetryQueue(env).length).toBeGreaterThan(0);
    expect(
      await postTelemetryBatch(
        resolveTelemetryConfig(env, asked),
        loadTelemetryQueue(env),
        1_000,
        posthog as unknown as typeof fetch,
      ),
    ).toBe(false);
    expect(posthog).not.toHaveBeenCalled();
    expect(startFlusher).not.toHaveBeenCalled();
  });

  it("sends what waited in an open program once the notice stands there", async () => {
    const telemetry = client();
    telemetry.capture("cli_invoked", { subcommand: "chat", exit_code: 1 });
    expect(await telemetry.flush()).toBe(false);
    expect(telemetryNoticeIsDue(env, asked)).toBe(true);
    expect(maybeConsumeFirstRunTelemetryNotice(env, asked)).toBeDefined();
    expect(telemetryNoticeIsDue(env, asked)).toBe(false);
    telemetry.capture("cli_invoked", { subcommand: "chat", exit_code: 2 });
    expect(await telemetry.flush()).toBe(true);
    telemetry.dispose();
    expect(codes()).toEqual([1, 2]);
  });

  it.each([
    { OMEGA_TELEMETRY: "0" },
    { DO_NOT_TRACK: "1" },
    { OMEGA_OFFLINE: "1" },
    { CI: "1" },
    { OMEGA_POSTHOG_KEY: "" },
  ])("has nothing to be told with %j", (off) => {
    env = { ...env, ...off };
    expect(telemetryNoticeIsDue(env, asked)).toBe(false);
    expect(maybeConsumeFirstRunTelemetryNotice(env, asked)).toBeUndefined();
    expect(existsSync(path.join(home, ".omega"))).toBe(false);
  });
});

it("events leave the program in one place only, which asks for the notice", () => {
  const src = fileURLToPath(new URL("..", import.meta.url));
  const senders = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/u.test(file) && !/\.test\.|test-helper/u.test(file))
    .filter((file) => /\}\/(?:batch|capture)\//u.test(readFileSync(path.join(src, file), "utf8")));
  expect(senders.map((file) => file.replaceAll(path.sep, "/"))).toEqual([
    "telemetry/detached-flush.ts",
  ]);
});
