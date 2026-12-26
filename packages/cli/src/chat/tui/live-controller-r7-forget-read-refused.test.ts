/**
 * R7 MEM-R6-1 (TUI path): `/forget` over a store whose read is refused (search and list reject, as a hard-linked document does) does not resolve
 * to an empty erased list, which App.tsx renders as "nothing remembered matched"; it rejects with the fixed note App.tsx shows. Synthetic fixtures; canaries FORGET_CANARY_<n>.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

class Fixture implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(_request: ModelRequest): Promise<{ content: string }> { return { content: "ok" }; }
  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> { yield { kind: "model.stream.completed", response: { content: "ok" } }; }
}

const handlers: TuiEventHandlers = {
  onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {}, onStatus: () => {},
  onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
};

describe("R7 MEM-R6-1 TUI: forgetUserFact over a refused read", () => {
  it("does not resolve to an empty erased list (App.tsx would say nothing matched)", async () => {
    const brainDir = await mkdtemp(path.join(tmpdir(), "omega-r7-tui-forget-"));
    dirs.push(brainDir);
    const refused = () => Promise.reject(Object.assign(new Error("A read in the memory store directory was refused: target is hardlinked. Nothing was read."), { code: "MEM_STORE_FILE_REFUSED", reason: "target_is_hardlinked" }));
    class Refusing extends InMemoryMemoryStore {
      override search(): ReturnType<InMemoryMemoryStore["search"]> { return refused(); }
      override list(): ReturnType<InMemoryMemoryStore["list"]> { return refused(); }
    }
    const controller = createLiveTuiController({
      io: { provider: new Fixture(), memory: new Refusing(), sessionStore: new InMemoryDurableRunStore(), workspace: process.cwd() },
      args: ["--model", "fixture", "--project", "r7-forget-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd()
    });
    try {
      await controller.start(handlers);
      const settled = await controller.forgetUserFact!("safe code FORGET_CANARY_811").then(
        (gone) => ({ resolved: gone }),
        (error: unknown) => ({ rejected: error instanceof Error ? error.message : String(error) })
      );
      expect(settled, "a refused read is not reported as an empty erased list").not.toEqual({ resolved: [] });
      // The rejection is the fixed value-free note App.tsx shows: no error text, no path, no query.
      expect(settled).toEqual({ rejected: "could not read memory; nothing was forgotten" });
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown(); else controller.stop();
    }
  }, 60000);
});
