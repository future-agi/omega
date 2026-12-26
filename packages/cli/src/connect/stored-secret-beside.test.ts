import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectStoreIdentity, connectStoreIdentityBesideWrites } from "./stored-secret-values.js";

const drive = vi.hoisted(() => ({ asked: 0, open: 0, isSilent: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const watched =
    <A extends unknown[], R>(ask: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      drive.asked += 1;
      if (drive.isSilent) return new Promise<R>(() => undefined);
      drive.open += 1;
      return ask(...args).finally(() => (drive.open -= 1));
    };
  return { ...real, stat: watched(real.stat), lstat: watched(real.lstat) };
});

let home: string;
let env: NodeJS.ProcessEnv;
const save = (value: string, folder = home): void => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, "connect.json"),
    JSON.stringify({ credentials: { example: { secret: value } } }),
  );
};
const now = (): string => connectStoreIdentity(env);
async function answered(): Promise<void> {
  do await new Promise((resolve) => setImmediate(resolve));
  while (drive.open > 0);
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-beside-"));
  env = { OMEGA_HOME: home, HOME: home };
  Object.assign(drive, { asked: 0, open: 0, isSilent: false });
  vi.useFakeTimers({ toFake: ["performance"] });
  save("one");
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

it("knows a change at once for a text that shows something new, and beside all others about a second later", async () => {
  const identity = connectStoreIdentityBesideWrites(env);
  const before = identity(false);
  expect(before).toBe(now());
  await answered();
  vi.advanceTimersByTime(1_000);
  identity(false);
  await answered();
  save("two words");
  expect(identity(false)).toBe(before); // written with what was known
  vi.advanceTimersByTime(1_000);
  identity(false);
  await answered();
  expect(identity(false)).toBe(now());
  save("three");
  expect(identity(true)).toBe(now());
});

it("looks at most once a second, and never while nothing is written", async () => {
  const identity = connectStoreIdentityBesideWrites(env);
  identity(true);
  for (let write = 0; write < 100; write += 1) {
    identity(false);
    await answered();
    vi.advanceTimersByTime(50);
  }
  expect(drive.asked).toBe(2 * 5); // the store, and the file that names the saved profile
  vi.advanceTimersByTime(60_000);
  await answered();
  expect(drive.asked).toBe(2 * 5);
});

it("follows a profile that another window has chosen, and a store that comes or goes", async () => {
  const identity = connectStoreIdentityBesideWrites(env);
  const look = async (): Promise<string> => {
    vi.advanceTimersByTime(1_000);
    identity(false);
    await answered();
    return identity(false);
  };
  identity(true);
  expect(await look()).toBe(now());
  save("of the profile", path.join(home, "profiles", "work"));
  writeFileSync(path.join(home, "profiles.json"), JSON.stringify({ activeName: "work" }));
  expect(await look()).toBe(now());
  save("changed there", path.join(home, "profiles", "work"));
  expect(await look()).toBe(now());
  renameSync(path.join(home, "connect.json"), path.join(home, "gone.json"));
  expect(await look()).toBe(now());
});

it("holds no write while the drive does not answer", async () => {
  const identity = connectStoreIdentityBesideWrites(env);
  const before = identity(true);
  drive.isSilent = true;
  for (let write = 0; write < 20; write += 1) {
    expect(identity(false)).toBe(before);
    vi.advanceTimersByTime(5_000);
    await answered();
  }
  expect(drive.asked).toBe(2);
});
