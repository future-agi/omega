// An entry added into a project outside the checkout runs there: its Node children resolve @omega/*.
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { spawnCapture } from "./hub-runner.js";
import { REPO_ROOT, captureIo, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
const entry = "payment-saga";

describe("omega hub add then run, outside the checkout", () => {
  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", entry)))("runs an entry that starts its own Node child", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    expect(await hubCommand(["add", entry], captureIo({ cwd: hub.work }).io)).toBe(0);
    // payment-saga saves its durable runs, encrypted at rest: give it this file's OMEGA_STORE_KEY (vitest.setup.ts), or it
    // would make a store.key under the HOME the tests started with. captureIo passes no variable it is not given.
    const run = captureIo({
      cwd: hub.work,
      env: { OMEGA_STORE_KEY: process.env.OMEGA_STORE_KEY },
      spawn: async (args, options) => {
        const result = await spawnCapture(args, { ...options, env: { ...options.env, NODE_NO_WARNINGS: "1" }, timeoutMs: 90_000 });
        return result.code ?? 1;
      }
    });
    expect(await hubCommand(["run", entry], run.io)).toBe(0);
  }, 120_000);
});
