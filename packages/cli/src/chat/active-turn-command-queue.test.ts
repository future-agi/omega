import { describe, expect, it } from "vitest";
import {
  ChatSlashRegistry,
  type ChatSlashCommand
} from "../chat-slash-registry.js";
import { createChatActiveTurnCommandQueue } from "./active-turn-command-queue.js";
import { createChatBufferedLineQueueController } from "./input-source.js";
import type { ChatSlashRuntimeContext } from "./slash-command-runtime.js";

interface TestContext extends ChatSlashRuntimeContext {
  readonly log: string[];
}

describe("active turn command queue", () => {
  it("queues command-only slash commands during an active turn and drains them after the turn", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/actions"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const writes: string[] = [];
    let unsubscribeCalls = 0;
    const queue = createChatActiveTurnCommandQueue({
      io: {
        stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } },
        onActiveTurnLine: () => () => { unsubscribeCalls += 1; }
      },
      json: false,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const controller = new AbortController();
    const cleanup = queue.attachTurnAbort(controller);

    expect(queue.onBufferedLine("/actions --json")).toBe("consume");
    expect(controller.signal.aborted).toBe(false);
    expect(queue.snapshot()).toEqual(expect.objectContaining({
      protocol: "omega-chat-active-turn-queue/v0",
      status: "active",
      activeTurn: true,
      totals: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 }
    }));
    expect(queue.snapshot().items).toEqual([
      expect.objectContaining({
        id: 1,
        input: "/actions --json",
        kind: "command-only-slash",
        disposition: "consume",
        drain: "after-active-turn",
        token: "/actions",
        turnEffect: "command-only"
      })
    ]);
    cleanup();

    await queue.drain();

    expect(ctx.log).toEqual(["/actions --json"]);
    expect(ctx.pendingTurnInput).toBeUndefined();
    expect(writes.join("")).toContain("queued command-only slash after active turn: /actions --json");
    expect(writes.join("")).toContain("next: /activity --json | /now --json | /queue --json | /retry --json | /stop | /cancel");
    expect(writes.join("")).toContain("queue: total=1 command-only=1 next-turn=0 | inspect: /queue --json");
    expect(queue.snapshot().totals).toEqual({ queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 });
    expect(unsubscribeCalls).toBe(1);
  });

  it("a person's own command with the name of a newer built-in is their next turn; /omega:<name> and the other built-ins run after this one", async () => {
    const own: ChatSlashCommand<TestContext> = {
      ...command("/pr"),
      source: "extension",
      run: (_line, ctx) => { ctx.pendingTurnInput = "Do my pr."; }
    };
    const registry = new ChatSlashRegistry<TestContext>().register(command("/pr")).register(command("/state"));
    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    const queue = createChatActiveTurnCommandQueue({ io: {}, json: true, slashCtx: ctx, slashRegistry: registry, stopCommands: new Set() });
    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/pr first"), "the built-in, while nobody has the name").toBe("consume");
    registry.registerOwn(() => [own]);
    expect(queue.onBufferedLine("/pr second")).toBe("queue");
    expect(queue.onBufferedLine("/omega:pr third")).toBe("consume");
    expect(queue.onBufferedLine("/omega:state")).toBe("consume");
    registry.registerOwn(() => []);
    expect(queue.onBufferedLine("/state")).toBe("consume");
    cleanup();
    await queue.drain();
    expect(ctx.log).toEqual(["/pr first", "/pr third", "/state", "/state"]);
    // The next turn: the line runs as it does when nothing else does.
    registry.registerOwn(() => [own]);
    await registry.dispatch("/pr second", ctx);
    expect(ctx.pendingTurnInput).toBe("Do my pr.");
  });

  it("dispatches active-turn inspect commands immediately without adding queue items", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const writes: string[] = [];
    const snapshots: Array<{ queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number }> = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {
        stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } }
      },
      json: false,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"]),
      onImmediateCommand: async (line) => {
        ctx.pendingTurnInput = undefined;
        await registry.dispatch(line, ctx);
      },
      onQueueChanged: (snapshot) => {
        snapshots.push(snapshot.totals);
      }
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    cleanup();
    await queue.drain();

    expect(ctx.log).toEqual(["/status --json"]);
    expect(ctx.pendingTurnInput).toBeUndefined();
    expect(writes.join("")).toContain("running live inspect during active turn: /status --json");
    expect(writes.join("")).toContain("queue: total=0 command-only=0 next-turn=0 | inspect: /queue --json");
    expect(queue.snapshot().totals).toEqual({ queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 });
    expect(snapshots).toEqual([]);
  });

  it("aborts the current turn for stop commands without queueing a slash dispatch", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    const writes: string[] = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {
        stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } }
      },
      json: false,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const controller = new AbortController();
    const cleanup = queue.attachTurnAbort(controller);

    expect(queue.onBufferedLine("/cancel")).toBe("consume");
    cleanup();
    await queue.drain();

    expect(controller.signal.aborted).toBe(true);
    expect(ctx.log).toEqual([]);
    expect(writes.join("")).toContain("active turn interrupted by /cancel; current request aborted and command was not queued");
    expect(writes.join("")).toContain("next: /activity --json | /now --json | /queue --json | /retry --json | /stop | /cancel");
    expect(queue.snapshot().totals).toEqual({ queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 });
  });

  it("hands queued loop-only commands back to the chat loop instead of rendering unknown slash errors", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const writes: string[] = [];
    const loopCommands: string[] = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {
        stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } }
      },
      json: false,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"]),
      loopCommands: new Set(["/exit", "/quit"]),
      onLoopCommand: (line) => {
        loopCommands.push(line);
      }
    });

    const controller = new AbortController();
    const cleanup = queue.attachTurnAbort(controller);

    expect(queue.onBufferedLine("/exit")).toBe("consume");
    expect(controller.signal.aborted).toBe(false);
    expect(queue.snapshot()).toEqual(expect.objectContaining({
      totals: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 1 },
      items: [expect.objectContaining({ kind: "loop-command", input: "/exit", drain: "after-active-turn" })]
    }));
    cleanup();

    await queue.drain();

    expect(loopCommands).toEqual(["/exit"]);
    expect(ctx.log).toEqual([]);
    expect(ctx.pendingTurnInput).toBeUndefined();
    expect(writes.join("")).toContain("queued command-only slash after active turn: /exit");
    expect(writes.join("")).not.toContain("Unknown slash command");
  });

  it("tracks next-turn input until the main loop dequeues it", async () => {
    const registry = new ChatSlashRegistry<TestContext>()
      .register(command("/status"))
      .register(command("/review"));
    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    const writes: string[] = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {
        stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } }
      },
      json: false,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const controller = new AbortController();
    const cleanup = queue.attachTurnAbort(controller);

    expect(queue.onBufferedLine("write tests next")).toBe("queue");
    expect(queue.onBufferedLine("/review src/chat")).toBe("queue");
    expect(queue.snapshot()).toEqual(expect.objectContaining({
      totals: { queued: 2, afterTurnCommands: 0, nextTurnInputs: 2, loopCommands: 0 }
    }));
    expect(queue.snapshot().items).toEqual([
      expect.objectContaining({ id: 1, kind: "next-turn-prompt", input: "write tests next", drain: "next-model-turn" }),
      expect.objectContaining({ id: 2, kind: "model-turn-slash", input: "/review src/chat", drain: "next-model-turn", turnEffect: "model-turn" })
    ]);
    cleanup();

    queue.noteLineDequeued("write tests next");
    expect(queue.snapshot().totals).toEqual({ queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 });
    queue.noteLineDequeued("/review src/chat");
    expect(queue.snapshot().totals).toEqual({ queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 });
    expect(writes.join("")).toContain("queue: total=1 command-only=0 next-turn=1 | inspect: /queue --json");
    expect(writes.join("")).toContain("queue: total=2 command-only=0 next-turn=2 | inspect: /queue --json");
  });

  it("notifies live terminal observers when the active-turn queue changes", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    const snapshots: Array<{ queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number }> = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"]),
      onQueueChanged: (snapshot) => {
        snapshots.push(snapshot.totals);
      }
    });

    const cleanup = queue.attachTurnAbort(new AbortController());

    expect(queue.onBufferedLine("write tests next")).toBe("queue");
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    queue.noteLineDequeued("write tests next");
    const removeReceipt = queue.removeItem(2);
    cleanup();
    await queue.drain();

    expect(removeReceipt.status).toBe("removed");
    expect(snapshots).toEqual([
      { queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 },
      { queued: 2, afterTurnCommands: 1, nextTurnInputs: 1, loopCommands: 0 },
      { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
      { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 }
    ]);
    expect(ctx.log).toEqual([]);
  });

  it("notifies live terminal observers and emits a command-error receipt when a queued command fails during drain", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register({
      name: "/status",
      summary: "/status",
      acceptsArgs: true,
      run: () => {
        throw new Error("status failed");
      }
    });
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const writes: string[] = [];
    const snapshots: Array<{ queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number }> = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {
        stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } }
      },
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"]),
      onQueueChanged: (snapshot) => {
        snapshots.push(snapshot.totals);
      }
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    cleanup();

    await expect(queue.drain()).resolves.toBeUndefined();

    expect(ctx.pendingTurnInput).toBeUndefined();
    expect(JSON.parse(writes.join(""))).toEqual({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: "/status --json",
        token: "/status",
        reason: "queued-command-dispatch-failed",
        detail: "status failed",
        queue: {
          id: 1,
          kind: "command-only-slash",
          drain: "after-active-turn"
        },
        next: {
          queue: "/queue --json",
          status: "/status --json",
          activity: "/activity --json"
        }
      }
    });
    expect(queue.snapshot().totals).toEqual({ queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 });
    expect(snapshots).toEqual([
      { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
      { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 }
    ]);
  });

  it("continues draining later queued commands after a command failure", async () => {
    const registry = new ChatSlashRegistry<TestContext>()
      .register({
        name: "/status",
        summary: "/status",
        acceptsArgs: true,
        run: () => {
          throw new Error("status failed");
        }
      })
      .register(command("/activity"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const writes: string[] = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {
        stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } }
      },
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    expect(queue.onBufferedLine("/activity --json")).toBe("consume");
    cleanup();

    await expect(queue.drain()).resolves.toBeUndefined();

    expect(ctx.log).toEqual(["/activity --json"]);
    expect(ctx.pendingTurnInput).toBeUndefined();
    expect(JSON.parse(writes.join(""))).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/status --json",
        reason: "queued-command-dispatch-failed",
        detail: "status failed",
        queue: {
          id: 1,
          kind: "command-only-slash",
          drain: "after-active-turn"
        }
      })
    });
    expect(queue.snapshot().totals).toEqual({ queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 });
  });

  it("removes queued command-only entries before they drain", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    cleanup();

    const receipt = queue.removeItem(1);
    expect(receipt).toEqual(expect.objectContaining({
      protocol: "omega-chat-active-turn-queue-mutation/v0",
      action: "remove",
      status: "removed",
      requestedId: 1,
      removed: [expect.objectContaining({ id: 1, input: "/status --json", drain: "after-active-turn" })],
      blocked: [],
      totals: {
        before: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
        after: { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 }
      }
    }));

    await queue.drain();
    expect(ctx.log).toEqual([]);
  });

  it("clears command-only entries and controllable next-turn input from the real input buffer", () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const bufferedLineQueue = createChatBufferedLineQueueController();
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"]),
      bufferedLineQueue
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    expect(queue.onBufferedLine("write tests next")).toBe("queue");
    bufferedLineQueue.enqueue("write tests next");
    cleanup();

    const receipt = queue.clearItems();
    expect(receipt.status).toBe("cleared");
    expect(receipt.removed).toEqual([
      expect.objectContaining({ id: 1, input: "/status --json", drain: "after-active-turn" }),
      expect.objectContaining({ id: 2, input: "write tests next", drain: "next-model-turn" })
    ]);
    expect(receipt.blocked).toEqual([]);
    expect(queue.snapshot().totals).toEqual({ queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 });
    expect(bufferedLineQueue.snapshot()).toEqual([]);
  });

  it("blocks next-turn removal when no input buffer controller is attached", () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("write tests next")).toBe("queue");
    cleanup();

    const receipt = queue.removeItem(1);
    expect(receipt).toEqual(expect.objectContaining({
      action: "remove",
      status: "blocked",
      requestedId: 1,
      removed: [],
      blocked: [expect.objectContaining({
        id: 1,
        reason: "input-buffer-not-controllable"
      })],
      totals: {
        before: { queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 },
        after: { queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 }
      }
    }));
  });

  it("keeps blocked next-turn input visible when clear can only remove command-only entries", () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const snapshots: Array<{ queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number }> = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"]),
      onQueueChanged: (snapshot) => {
        snapshots.push(snapshot.totals);
      }
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    expect(queue.onBufferedLine("write tests next")).toBe("queue");
    cleanup();

    const receipt = queue.clearItems();

    expect(receipt).toEqual(expect.objectContaining({
      action: "clear",
      status: "partial",
      removed: [expect.objectContaining({ id: 1, input: "/status --json", drain: "after-active-turn" })],
      blocked: [expect.objectContaining({
        id: 2,
        input: "write tests next",
        reason: "input-buffer-not-controllable",
        next: expect.stringContaining("/stop or /cancel")
      })],
      totals: {
        before: { queued: 2, afterTurnCommands: 1, nextTurnInputs: 1, loopCommands: 0 },
        after: { queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 }
      }
    }));
    expect(queue.snapshot().items).toEqual([
      expect.objectContaining({ id: 2, input: "write tests next", drain: "next-model-turn" })
    ]);
    expect(snapshots).toEqual([
      { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
      { queued: 2, afterTurnCommands: 1, nextTurnInputs: 1, loopCommands: 0 },
      { queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 }
    ]);
  });

  it("edits a queued command-only entry so the rewritten line is what drains and runs", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const snapshots: Array<{ queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number }> = [];
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"]),
      onQueueChanged: (snapshot) => {
        snapshots.push(snapshot.totals);
      }
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");

    const receipt = queue.editItem(1, "/status --json verbose");
    expect(receipt).toEqual(expect.objectContaining({
      protocol: "omega-chat-active-turn-queue-mutation/v0",
      action: "edit",
      status: "edited",
      requestedId: 1,
      removed: [],
      edited: [expect.objectContaining({ id: 1, input: "/status --json verbose", preview: "/status --json verbose", drain: "after-active-turn" })],
      blocked: [],
      totals: {
        before: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
        after: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 }
      }
    }));
    expect(queue.snapshot().items).toEqual([
      expect.objectContaining({ id: 1, input: "/status --json verbose", preview: "/status --json verbose" })
    ]);
    cleanup();

    await queue.drain();

    // The dispatched line — not just the snapshot preview — must reflect the edit.
    expect(ctx.log).toEqual(["/status --json verbose"]);
    expect(snapshots).toEqual([
      { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
      { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
      { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 }
    ]);
  });

  it("returns empty when the edit text is blank", () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    cleanup();

    const receipt = queue.editItem(1, "   ");
    expect(receipt).toEqual(expect.objectContaining({
      action: "edit",
      status: "empty",
      requestedId: 1,
      removed: [],
      blocked: []
    }));
    expect(queue.snapshot().items).toEqual([
      expect.objectContaining({ id: 1, input: "/status --json" })
    ]);
  });

  it("returns not-found when the edited id is absent", () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("/status --json")).toBe("consume");
    cleanup();

    const receipt = queue.editItem(99, "/status --json verbose");
    expect(receipt).toEqual(expect.objectContaining({
      action: "edit",
      status: "not-found",
      requestedId: 99,
      removed: [],
      blocked: []
    }));
  });

  it("blocks editing next-turn input, mirroring remove's blocked parity", () => {
    const registry = new ChatSlashRegistry<TestContext>().register(command("/status"));
    const ctx: TestContext = { pendingTurnInput: "stale", log: [] };
    const queue = createChatActiveTurnCommandQueue({
      io: {},
      json: true,
      slashCtx: ctx,
      slashRegistry: registry,
      stopCommands: new Set(["/stop", "/cancel"])
    });

    const cleanup = queue.attachTurnAbort(new AbortController());
    expect(queue.onBufferedLine("write tests next")).toBe("queue");
    cleanup();

    const receipt = queue.editItem(1, "write better tests next");
    expect(receipt).toEqual(expect.objectContaining({
      action: "edit",
      status: "blocked",
      requestedId: 1,
      removed: [],
      blocked: [expect.objectContaining({
        id: 1,
        reason: "input-buffer-not-controllable"
      })],
      totals: {
        before: { queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 },
        after: { queued: 1, afterTurnCommands: 0, nextTurnInputs: 1, loopCommands: 0 }
      }
    }));
    // Next-turn input text is unchanged because the edit is blocked.
    expect(queue.snapshot().items).toEqual([
      expect.objectContaining({ id: 1, input: "write tests next" })
    ]);
  });
});

function command(name: string): ChatSlashCommand<TestContext> {
  return {
    name,
    summary: name,
    acceptsArgs: true,
    run: (line, ctx) => {
      ctx.log.push(line);
    }
  };
}
