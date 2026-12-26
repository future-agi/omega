import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";

let root: string | undefined;
let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await close?.();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

it("shows the branch that is checked out after each answer", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "omega-branch-shown-"));
  root = folder;
  const git = (...args: string[]) => execFileSync("git", ["-C", folder, ...args]);
  git("init", "-q", "-b", "main");
  git("-c", "user.name=n", "-c", "user.email=a@b.c", "commit", "-q", "--allow-empty", "-m", "one");
  const provider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "done" }),
    async *stream() {
      git("switch", "-qc", "next");
      yield { kind: "model.stream.delta", content: "done" };
      yield { kind: "model.stream.completed", response: { content: "done" } };
    },
  } as unknown as ModelProvider;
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
  close = async () => live.shutdown?.();
  const nothing = (): void => {};
  let shown: string | undefined;
  await live.start({
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: (status) => {
      shown = status.branch ?? shown;
    },
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
  expect(shown).toBe("main");
  live.submit("go");
  await vi.waitFor(() => expect(shown).toBe("next"), { timeout: 20_000 });
}, 60_000);
