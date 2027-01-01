/** The launch has read the branch of the folder. The controller shows that one, and starts no git that its start would wait for. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { currentGitBranch, currentGitBranchAsync } from "../git-branch.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

vi.mock("../git-branch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git-branch.js")>()),
  currentGitBranch: vi.fn(() => "read-sync"),
  currentGitBranchAsync: vi.fn(async () => "read-again"),
}));

let folder: string;
let controller: ChatTuiController | undefined;
beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "omega-branch-at-start-"));
  vi.mocked(currentGitBranch).mockClear();
  vi.mocked(currentGitBranchAsync).mockClear();
});
afterEach(async () => {
  await (controller?.shutdown?.() ?? Promise.resolve(controller?.stop()));
  controller = undefined;
  await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

async function firstBranch(given: {
  readonly branchAtStart?: string;
}): Promise<string | undefined> {
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: folder },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: folder,
    ...given,
  });
  const branches: string[] = [];
  const nothing = (): void => {};
  const events: TuiEventHandlers = {
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: ({ branch }) => void (branch !== undefined && branches.push(branch)),
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  await controller.start(events);
  if (branches.length === 0) {
    await vi.waitFor(() => expect(branches.length).toBeGreaterThan(0));
  }
  return branches[0];
}

it("shows the branch of the launch and does not wait for git", async () => {
  expect(await firstBranch({ branchAtStart: "feature" })).toBe("feature");
  expect(currentGitBranch).not.toHaveBeenCalled();
}, 45_000);

it("reads it behind the launch when the launch had none", async () => {
  expect(await firstBranch({})).toBe("read-again");
  expect(currentGitBranch).not.toHaveBeenCalled();
  expect(currentGitBranchAsync).toHaveBeenCalled();
}, 45_000);
