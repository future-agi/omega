import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ownExecInput, spawnCapped } from "./exec.js";
// No cleanup-policy module or input exists. Unknown symbol hints are inert.
const unrelatedHint = Symbol("fixture cleanup hint");

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
const wallSetTimeout = setTimeout;
const wallClearTimeout = clearTimeout;
async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = wallSetTimeout(() => reject(new Error("Own policy fixture deadline exceeded.")), 5_000);
    })]);
  } finally { if (timer !== undefined) wallClearTimeout(timer); }
}
beforeEach(() => { vi.mocked(spawn).mockReset(); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each([
  { id: "F6-OWN-B0", classBase: false, policy: "false" }, { id: "F6-OWN-C0", classBase: true, policy: "false" },
  { id: "F6-OWN-B1", classBase: false, policy: "invalid" }, { id: "F6-OWN-C1", classBase: true, policy: "invalid" },
  { id: "F6-OWN-B2", classBase: false, policy: "throw" }, { id: "F6-OWN-C2", classBase: true, policy: "throw" },
  { id: "F6-OWN-B3", classBase: false, policy: "getter" }, { id: "F6-OWN-C3", classBase: true, policy: "getter" },
])("$id", async row => {
  const signals: string[] = []; let reads = 0;
  vi.spyOn(process, "kill").mockImplementation((_pid, signal) => { signals.push(String(signal)); return true; });
  const child = Object.assign(new EventEmitter(), { pid: 424242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const controller = new AbortController();
  class Base {}
  const prototype: object = row.classBase ? Base.prototype : {};
  Object.defineProperty(prototype, unrelatedHint, row.policy === "getter"
    ? { get() { reads++; throw undefined; } }
    : { value: row.policy === "invalid" ? false : () => { reads++; if (row.policy === "throw") throw undefined; return false; } });
  const input = Object.assign(row.classBase ? new Base() : Object.create(prototype) as object, {
    command: "fixture", args: [], cwd: "/fixture", timeoutMs: 30_000, maxOutputBytes: 100, env: {}, signal: controller.signal,
  });
  expect(!Object.hasOwn(ownExecInput(input), unrelatedHint),
    "F6 request capture does not promote unrelated custom-prototype symbols").toBe(true);
  // Feed the original inherited object directly to spawnCapped, not a copy that
  // already stripped the policy. This independently pins primitive capture.
  const running = spawnCapped(input);
  try {
    controller.abort(); await deadline(vi.advanceTimersByTimeAsync(1_500)); child.emit("close", 0, null);
    const terminal = await deadline(running);
    expect(reads === 0 && terminal.cancelled === true && !terminal.timedOut && signals.join(",") === "SIGTERM,SIGKILL",
      "F6 primitive capture ignores inherited false invalid throwing and accessor policies").toBe(true);
  } finally {
    child.emit("close", 0, null); await deadline(running);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  }
});

it("F6-OWN-ACCESSOR-001", () => {
  let reads = 0;
  const input = { command: "fixture" };
  Object.defineProperty(input, unrelatedHint, { get() { reads++; throw undefined; } });
  expect(!Object.hasOwn(ownExecInput(input), unrelatedHint) && reads === 0,
    "F6 even an own accessor is not an own data policy and is never invoked").toBe(true);
});
