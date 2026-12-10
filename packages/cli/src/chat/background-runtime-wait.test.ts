import { describe, expect, it, vi } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class GatedProvider implements ModelProvider {
  readonly id = "background-wait-provider";
  readonly supports = ["text"] as const;
  readonly calls: Deferred[] = [];
  private releaseFutureCalls = false;

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    const gate = deferred();
    this.calls.push(gate);
    if (this.releaseFutureCalls) {
      gate.resolve();
    }
    await gate.promise;
    return { content: "bounded background artifact" };
  }

  releaseAll(): void {
    this.releaseFutureCalls = true;
    for (const call of this.calls) {
      call.resolve();
    }
  }
}

describe("chat background runtime selected-task wait", () => {
  it("settles when the selected lane completes even while an unrelated lane keeps running", async () => {
    const provider = new GatedProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: provider.id,
      tools: [],
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "background-wait", workspaceId: "project" },
      metadata: { chatSessionId: "background-wait", projectId: "project" },
    });
    const neverTimeout = new Promise<void>(() => {});
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: { stdout: { write: () => true } },
      isTty: false,
      json: false,
      sessionStore,
      sessionRecord,
      sessionId: "background-wait",
      projectId: "project",
      workspaceRoot: process.cwd(),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: () => neverTimeout,
      subagents: [{
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        instructions: "Inspect only.",
      }],
      worktreeSweepFs: {
        listCandidates: () => [],
        directorySizeBytes: () => 0,
        removeDirectory: () => {},
      },
    });

    const selected = await runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "selected lane",
    });
    const unrelated = await runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "unrelated lane",
    });
    // Runs sharing one chat session enter the provider serially. The unrelated task is
    // already a live lane, but it remains queued until the selected task leaves the provider. The
    // check holds over real time, so it does not rest on how many awaits precede the provider call.
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    await new Promise((done) => setTimeout(done, 100));
    expect(provider.calls).toHaveLength(1);
    if (!selected.ok || selected.id === undefined || !unrelated.ok || unrelated.id === undefined) {
      throw new Error("fixture failed to launch both background lanes");
    }
    const selectedId = selected.id;
    const unrelatedId = unrelated.id;

    try {
      let waitSettled = false;
      const waiting = runtime.waitForBackgroundTask(selectedId, 2_000).then(() => {
        waitSettled = true;
      });
      await Promise.resolve();
      expect(waitSettled).toBe(false);

      provider.calls[0]?.resolve();
      await waiting;

      expect(waitSettled).toBe(true);
      expect(runtime.tasks.find((task) => task.id === selectedId)?.status).toBe("done");
      // The selected lane's call has left the provider, so the session's gate passes to the other lane.
      await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
      expect(runtime.tasks.find((task) => task.id === unrelatedId)?.status).toBe("running");
    } finally {
      provider.releaseAll();
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    }
  });
});
