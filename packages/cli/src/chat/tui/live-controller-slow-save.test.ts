import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ slow: undefined as Promise<void> | undefined, writes: 0 }));
vi.mock("../session-controls.js", async (original) => {
  const real = await original<typeof import("../session-controls.js")>();
  return {
    ...real,
    persistTranscriptToRecord: async (
      ...write: Parameters<typeof real.persistTranscriptToRecord>
    ) => {
      disk.writes += 1;
      await disk.slow;
      return real.persistTranscriptToRecord(...write);
    },
  };
});
const { createLiveTuiController } = await import("./live-controller.js");

let root: string | undefined;
let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await close?.();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

const provider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "done" }),
  async *stream() {
    yield { kind: "model.stream.delta", content: "done" };
    yield { kind: "model.stream.completed", response: { content: "done" } };
  },
} as unknown as ModelProvider;

it("a finished turn is not called saved while its write still runs", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "omega-slow-save-"));
  root = folder;
  let land = (): void => {};
  disk.slow = new Promise<void>((resolve) => {
    land = resolve;
  });
  let settled = 0;
  const live = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace: folder,
      env: { ...process.env, HOME: folder, OMEGA_HOME: path.join(folder, "home") },
    },
    args: ["--model", "fixture", "--no-society-auto", "--session", "a"],
    workspaceRoot: folder,
  });
  close = async () => {
    land();
    await live.shutdown?.();
  };
  const nothing = (): void => {};
  await live.start({
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: (status) => {
      if (status.settledTurn === true) settled += 1;
    },
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
  live.submit("one");
  await vi.waitFor(() => expect(settled).toBe(1), { timeout: 20_000 });
  await vi.waitFor(() => expect(disk.writes).toBeGreaterThan(0), { timeout: 20_000 });
  live.stop();
  const save = live.savedOnExit?.();
  expect(save?.now).toBe(false);
  land();
  await expect(save?.done).resolves.toBe(true);
}, 60_000);
