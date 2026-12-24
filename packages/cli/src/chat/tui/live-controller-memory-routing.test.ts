import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  InMemoryDurableRunStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { registerLiveSession } from "../live-sessions.js";
import { openChatSessionStore, SESSION_SAVED_AGAIN_NOTICE } from "../session-controls.js";
import type { ChatSessionStoreV2 } from "../session-store-v2.js";
import { currentLiveChatSessionLoss, currentLiveChatSessionRef } from "../session-switch.js";
import { fileTuiInputHistoryStore, tuiInputHistoryFilePath } from "./input-history-store.js";
import { createLiveTuiController } from "./live-controller.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private side(request: ModelRequest): boolean {
    return [
      "harness-skeptic",
      "omega-executed-spec-verifier",
      "chat-model-skeptic-verifier",
    ].includes(request.agent.id);
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return this.side(request) ? SKEPTIC : { content: "Noted." };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.side(request) ? SKEPTIC : { content: "Noted." };
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): {
  handlers: TuiEventHandlers;
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
} {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const settled = (status: readonly Partial<TuiStatus>[]) =>
  status.filter((item) => item.settledTurn === true).length;

describe("the TUI memory store follows chat.memory.backends", () => {
  let workspaceRoot: string;
  let brainDir: string;
  let controller: ChatTuiController | undefined;
  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-memory-routes-"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    brainDir = await mkdtemp(path.join(tmpdir(), "omega-tui-memory-routes-brain-"));
  });
  afterEach(async () => {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
    controller = undefined;
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(brainDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  it("writes a routed scope to its configured file, as line-mode chat does", async () => {
    await mkdir(path.join(workspaceRoot, ".omega"), { recursive: true });
    await writeFile(
      path.join(workspaceRoot, ".omega", "chat.config.json"),
      JSON.stringify({
        memory: {
          backends: [{ type: "file", path: ".omega/session-memory.json", scopes: ["session"] }],
        },
      }),
    );
    // The project's own routes apply only in a trusted directory.
    const env = { ...process.env, OMEGA_HOME: brainDir };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env });
    const c = collector();
    controller = createLiveTuiController({
      io: {
        env,
        provider: new ScriptedProvider(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.submit("The deploy window is Friday at noon.");
    await vi.waitFor(() => expect(settled(c.status)).toBe(1), { timeout: 20_000 });

    expect(c.messages.some((m) => m.text.includes("TUI-TURN-001"))).toBe(false);
    await vi.waitFor(
      () =>
        expect(existsSync(path.join(workspaceRoot, ".omega", "session-memory.json"))).toBe(true),
      { timeout: 5_000 },
    );

    controller.dispatchSlash?.("/memory");
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("session-memory.json"))).toBe(true),
      { timeout: 20_000 },
    );
  }, 60_000);

  it("saves no queued prompt once the running chat turns incognito", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const c = collector();
    controller = createLiveTuiController({
      io: {
        env: { ...process.env, OMEGA_HOME: brainDir },
        provider: new ScriptedProvider(),
        sessionStore,
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    const queue = tuiTurnQueueOf(controller)!;
    const saved = async () => JSON.stringify(await sessionStore.list());
    queue.add("An ordinary follow-up");
    await vi.waitFor(async () => expect(await saved()).toContain("An ordinary follow-up"));

    controller.dispatchSlash?.("/incognito");
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("Incognito is on"))).toBe(true),
      { timeout: 20_000 },
    );
    queue.add("A private follow-up");
    await controller.shutdown?.();
    controller = undefined;
    expect(await saved()).not.toContain("A private follow-up");
  }, 60_000);

  // A turn settles on screen before its transcript is written.
  const transcriptSaved = (args: string[], env: NodeJS.ProcessEnv, text: string) =>
    vi.waitFor(
      async () => {
        const records = await openChatSessionStore(args, workspaceRoot, {}, env).list();
        expect(JSON.stringify(records.map((record) => record.metadata?.transcript))).toContain(
          text,
        );
      },
      { timeout: 20_000 },
    );

  it.each([
    ["/new", "New chat context started"],
    ["/delete confirm", "Deleted session"],
  ])(
    "saves a prompt queued after %s with the chat that goes on",
    async (command, receipt) => {
      const io = {
        env: { ...process.env, OMEGA_HOME: brainDir },
        provider: new ScriptedProvider(),
        workspace: workspaceRoot,
      };
      const args = ["--model", "fixture", "--brain-dir", brainDir, "--project", "queue-project"];
      const c = collector();
      controller = createLiveTuiController({ io, args, workspaceRoot });
      await controller.start(c.handlers);
      controller.submit("The deploy window is Friday at noon.");
      await vi.waitFor(() => expect(settled(c.status)).toBe(1), { timeout: 20_000 });
      await transcriptSaved(args, io.env, "The deploy window");
      tuiTurnQueueOf(controller)!.add("Queued before the switch");
      controller.dispatchSlash?.(command);
      await vi.waitFor(() => expect(c.messages.some((m) => m.text.includes(receipt))).toBe(true), {
        timeout: 20_000,
      });
      tuiTurnQueueOf(controller)!.add("Queued after the switch");
      const live = currentLiveChatSessionRef()!.sessionId;
      await controller.shutdown?.();
      controller = undefined;

      const records = await openChatSessionStore(args, workspaceRoot, {}, io.env).list();
      const holding = records.filter((record) =>
        JSON.stringify(record.metadata).includes("Queued after the switch"),
      );
      expect(holding).toHaveLength(1);
      expect(holding[0]!.metadata?.chatSessionId).toBe(live);
      expect(
        records.filter((record) =>
          JSON.stringify(record.metadata).includes("Queued before the switch"),
        ),
      ).toEqual(holding);

      const reopened = collector();
      controller = createLiveTuiController({
        io,
        args: [...args, "--session", String(holding[0]!.metadata?.chatSessionId)],
        workspaceRoot,
      });
      await controller.start(reopened.handlers);
      expect(
        tuiTurnQueueOf(controller)!
          .snapshot()
          .items.map((item) => item.input),
      ).toEqual(["Queued before the switch", "Queued after the switch"]);
    },
    60_000,
  );

  it("saves the chat again with its next turn when a session limit removed it, and says so", async () => {
    const io = {
      env: { ...process.env, OMEGA_HOME: brainDir },
      provider: new ScriptedProvider(),
      workspace: workspaceRoot,
    };
    const args = ["--model", "fixture", "--brain-dir", brainDir, "--project", "removed-project"];
    const c = collector();
    controller = createLiveTuiController({ io, args, workspaceRoot });
    await controller.start(c.handlers);
    controller.submit("The first message.");
    await vi.waitFor(() => expect(settled(c.status)).toBe(1), { timeout: 20_000 });
    const otherWindow = openChatSessionStore(args, workspaceRoot, {}, io.env) as ChatSessionStoreV2;
    const saved = async () => JSON.stringify((await otherWindow.list()).map((r) => r.metadata));
    await vi.waitFor(async () => expect(await saved()).toContain("The first message."), {
      timeout: 20_000,
    });
    await otherWindow.removeSessionRecords((await otherWindow.list()).map(({ id }) => id));
    expect(currentLiveChatSessionLoss()).toBe("record-removed");

    controller.submit("The second message.");
    await vi.waitFor(() => expect(settled(c.status)).toBe(2), { timeout: 20_000 });
    await vi.waitFor(
      () => expect(c.messages.filter((m) => m.text === SESSION_SAVED_AGAIN_NOTICE)).toHaveLength(1),
      { timeout: 20_000 },
    );
    expect(await saved()).toContain("The first message.");
    expect(await saved()).toContain("The second message.");
    expect(currentLiveChatSessionLoss()).toBeUndefined();
  }, 60_000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says that a deleted session's prompts are still in a history file it cannot change",
    async () => {
      const io = {
        env: { ...process.env, OMEGA_HOME: brainDir },
        provider: new ScriptedProvider(),
        workspace: workspaceRoot,
      };
      const historyFile = tuiInputHistoryFilePath(io.env);
      fileTuiInputHistoryStore(historyFile).append("The first message.");
      const c = collector();
      const args = ["--model", "fixture", "--brain-dir", brainDir, "--project", "kept-prompts"];
      controller = createLiveTuiController({ io, args, workspaceRoot });
      await controller.start(c.handlers);
      const firstSession = currentLiveChatSessionRef()!.sessionId;
      controller.submit("The first message.");
      await vi.waitFor(() => expect(settled(c.status)).toBe(1), { timeout: 20_000 });
      await transcriptSaved(args, io.env, "The first message.");
      controller.dispatchSlash?.("/new");
      await vi.waitFor(
        () => expect(currentLiveChatSessionRef()!.sessionId).not.toBe(firstSession),
        {
          timeout: 20_000,
        },
      );
      controller.submit("The second message.");
      await vi.waitFor(() => expect(settled(c.status)).toBe(2), { timeout: 20_000 });
      await chmod(historyFile, 0o000);
      // The parent process stands in for another chat with that session open.
      const live = registerLiveSession({
        sessionId: firstSession,
        workspace: workspaceRoot,
        surface: "fullscreen",
        env: io.env,
        pid: process.ppid,
      });
      expect(await controller.deleteSession!(firstSession)).toEqual({
        ok: false,
        sessionId: firstSession,
        reason: "open_elsewhere",
      });
      live.close();
      expect(await controller.deleteSession!(firstSession)).toMatchObject({
        ok: true,
        sessionId: firstSession,
        promptsKept: true,
      });
      controller.dispatchSlash?.("/delete confirm");
      await vi.waitFor(
        () =>
          expect(
            c.messages.some((m) => m.text.includes("prompts are still in the prompt history")),
          ).toBe(true),
        { timeout: 20_000 },
      );
      await chmod(historyFile, 0o600);
      expect(fileTuiInputHistoryStore(historyFile).load()).toEqual(["The first message."]);
    },
    60_000,
  );

  it("refuses /ingest once the running chat turns incognito, and saves no copy of the file", async () => {
    const document = path.join(workspaceRoot, "report.pdf");
    await writeFile(document, "%PDF-1.4\n% private\n%%EOF\n");
    const c = collector();
    controller = createLiveTuiController({
      io: {
        env: { ...process.env, OMEGA_HOME: brainDir },
        provider: new ScriptedProvider(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot,
    });
    await controller.start(c.handlers);
    controller.dispatchSlash?.("/incognito");
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("Incognito is on"))).toBe(true),
      { timeout: 20_000 },
    );
    controller.dispatchSlash?.(`/ingest ${document}`);
    await vi.waitFor(
      () => expect(c.messages.some((m) => m.text.includes("Nothing was ingested"))).toBe(true),
      { timeout: 20_000 },
    );
    expect(existsSync(path.join(workspaceRoot, ".omega", "media-vault"))).toBe(false);
  }, 60_000);
});
