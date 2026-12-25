import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiMessage, TuiStatus } from "./types.js";

class SimpleStubProvider implements ModelProvider {
  readonly id = "stub-model";
  readonly supports = ["text"] as const;
  async generate(_req: ModelRequest): Promise<ModelResponse> {
    return { content: "ok" };
  }
  async *stream(_req: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
  vi.unstubAllGlobals();
});

describe("live TUI controller auto model mode (item 3)", () => {
  it("stays off unless opted in, then announces per-turn pick and reason with zero config side effects", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-auto-model-"));
    dirs.push(dir);
    const messages: TuiMessage[] = [];
    const statuses: Partial<TuiStatus>[] = [];

    const controller = createLiveTuiController({
      args: ["--no-society-auto", "--trust-directory", "trusted"],
      workspaceRoot: dir,
      io: {
        provider: new SimpleStubProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: { ...process.env, HOME: dir, OMEGA_HOME: path.join(dir, ".omega") },
      },
    });

    await controller.start({
      onMessage: (m) => messages.push(m),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (s) => statuses.push(s),
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {},
    });

    await vi.waitFor(() => expect(statuses.some((s) => s.sessionReady === true)).toBe(true));

    // 1. Off by default (opt-in): Turn 1 emits no auto-model notice
    controller.submit("hi");
    await vi.waitFor(() =>
      expect(statuses.filter((s) => s.settledTurn === true).length).toBeGreaterThanOrEqual(1),
    );
    expect(messages.some((m) => m.text.includes("auto model:"))).toBe(false);

    // 2. Opt in via setAutoModel(true) -> Turn 2 announces pick & reason with zero chat.config.json writes
    controller.setAutoModel?.(true);
    controller.submit("refactor the retry loop for race conditions");
    await vi.waitFor(() =>
      expect(statuses.filter((s) => s.settledTurn === true).length).toBeGreaterThanOrEqual(2),
    );
    expect(messages.some((m) => m.text.includes("auto model: ON"))).toBe(true);
    const autoMsgs = messages.map((m) => `${m.role}:${m.text}`);
    expect(autoMsgs, JSON.stringify(autoMsgs)).toEqual(
      expect.arrayContaining([expect.stringMatching(/auto model: .+complex coding\/reasoning/)]),
    );
    expect(existsSync(path.join(dir, ".omega", "chat.config.json"))).toBe(false);

    await controller.shutdown?.();
  });
});

describe("a chat started with --model auto that has a Google key and a GitHub Copilot sign-in", () => {
  it("gives a question that mentions a picture file to the sign-in, and a hard one to the key", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: { message: "stub" } }, { status: 400 }));
    for (const [question, provider] of [
      ["look at shot.png and tell me what is wrong with the layout", "github-copilot"],
      ["prove that this has no race condition", "google"],
    ] as const) {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-auto-start-"));
      dirs.push(dir);
      const env = { PATH: process.env.PATH, HOME: dir, OMEGA_HOME: path.join(dir, ".omega"), OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" } as NodeJS.ProcessEnv;
      const store = new OmegaConnectStore({ dir: path.join(dir, ".omega"), env });
      const secret = new RedactedSecret("stand-in", "test");
      await store.setCredential({ vendor: "google", authMode: "apiKey", secret, source: "manual" });
      await store.setCredential({ vendor: "github-copilot", authMode: "oauth", secret, source: "login" });
      const said: string[] = [];
      const controller = createLiveTuiController({
        args: ["--model", "auto", "--no-society-auto", "--lean", "--trust-directory", "trusted"],
        workspaceRoot: dir,
        io: { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), workspace: dir, env },
      });
      await controller.start({
        onMessage: ({ text }) => void said.push(text),
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: () => {},
        onApproval: () => {},
        onModelOptions: () => {},
        onExit: () => {},
      });
      controller.submit(question);
      await vi.waitFor(() => expect(said.join("\n")).toMatch(/auto model: \S+ \(/u), { timeout: 20_000 });
      expect(said.find((text) => text.startsWith("auto model: ")), question).toContain(`(${provider})`);
      await controller.shutdown?.();
    }
  }, 60_000);
});
