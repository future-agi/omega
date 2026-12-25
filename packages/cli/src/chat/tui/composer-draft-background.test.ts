import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  backgroundComposerDraftStore,
  type ComposerDraftStore,
  fileComposerDraftStore,
  tuiComposerDraftFilePath,
} from "./composer-draft-store.js";

const drive = vi.hoisted(() => ({
  open: 0,
  writes: 0,
  most: 0,
  held: undefined as Promise<void> | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const writeFile = (async (...args: Parameters<typeof real.writeFile>) => {
    drive.writes += 1;
    drive.open += 1;
    drive.most = Math.max(drive.most, drive.open);
    await drive.held;
    return real.writeFile(...args).finally(() => (drive.open -= 1));
  }) as typeof real.writeFile;
  return { ...real, writeFile };
});

let home: string;
let env: NodeJS.ProcessEnv;
let store: ComposerDraftStore;
const text = (value: string) => ({ text: value, pastes: [] });
/** What another start of Omega would find. */
const saved = (session = "one"): string | undefined =>
  fileComposerDraftStore(env).load(session)?.text;
const settled = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 5_000 });

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-draft-later-"));
  env = { OMEGA_HOME: home };
  Object.assign(drive, { open: 0, writes: 0, most: 0, held: undefined });
  store = backgroundComposerDraftStore(env);
});
afterEach(() => {
  store.flush?.();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

it("is saved shortly after the last key, in few writes, and no key waits for it", async () => {
  for (let end = 1; end <= 40; end += 1) {
    store.save("one", text("a".repeat(end)));
    expect(store.load("one")?.text).toHaveLength(end);
  }
  expect(readdirSync(home)).toEqual([]);
  await settled(() => expect(saved()).toHaveLength(40));
  expect(drive.writes).toBeLessThanOrEqual(2);
  if (process.platform === "win32") return;
  const file = tuiComposerDraftFilePath("one", env);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
});

it("is saved while somebody goes on typing", async () => {
  const typing = setInterval(
    () => store.save("one", text(`${store.load("one")?.text ?? ""}a`)),
    20,
  );
  try {
    await settled(() => expect(saved()?.length).toBeGreaterThan(5));
  } finally {
    clearInterval(typing);
  }
});

it("goes when the line is sent, and the drafts of two chats do not mix", async () => {
  store.save("one", text("first"));
  store.save("two", text("second"));
  await settled(() => expect([saved("one"), saved("two")]).toEqual(["first", "second"]));
  store.clear("one");
  expect(store.load("one")).toBeUndefined();
  await settled(() => expect(existsSync(tuiComposerDraftFilePath("one", env))).toBe(false));
  expect(saved("two")).toBe("second");
});

it("is never written twice at once, and the last text wins over a slow write", async () => {
  let goOn = (): void => undefined;
  drive.held = new Promise((resolve) => (goOn = resolve));
  store.save("one", text("old"));
  await settled(() => expect(drive.open).toBe(1));
  store.save("one", text("new"));
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(drive.most).toBe(1);
  goOn();
  await settled(() => expect(saved()).toBe("new"));
  expect(drive.most).toBe(1);
});

it.each([
  ["waits to be saved", undefined, "typed last"],
  ["is just being written", "typed last", undefined],
  ["came during a write", "old", "typed last"],
])("is saved at once at the end of the chat when it %s", async (_when, first, then) => {
  let goOn = (): void => undefined;
  drive.held = new Promise((resolve) => (goOn = resolve));
  if (first !== undefined) {
    store.save("one", text(first));
    await settled(() => expect(drive.open).toBe(1));
  }
  if (then !== undefined) store.save("one", text(then));
  store.flush?.();
  expect(saved()).toBe("typed last");
  goOn();
  await settled(() => expect(drive.open).toBe(0));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(saved()).toBe("typed last");
});

it("is saved when the program ends right after the last key", () => {
  const module = new URL("../../../dist/chat/tui/composer-draft-store.js", import.meta.url).href;
  const program = `import { backgroundComposerDraftStore } from ${JSON.stringify(module)};
    backgroundComposerDraftStore().save("one", { text: "typed last", pastes: [] });
    process.exit(1);`;
  const ended = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    env: { ...process.env, ...env },
  });
  expect(ended.status, String(ended.stderr)).toBe(1);
  expect(saved()).toBe("typed last");
});
