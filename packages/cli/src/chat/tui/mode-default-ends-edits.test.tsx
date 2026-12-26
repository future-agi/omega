/** "2 yes, and all edits, in this chat" ends when the person goes back to the mode that asks, in the full-screen chat too. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
const ends: Array<() => unknown> = [];
afterEach(async () => {
  cleanup();
  while (ends.length > 0) await ends.pop()!();
});

/** Each message "change WORD" writes WORD into a.txt. */
class Writes implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private calls = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (/skeptic|verifier|monitor|critic/u.test(request.agent.id))
      return {
        content:
          'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
      };
    const words = [...JSON.stringify(request.messages).matchAll(/change (\w+)/gu)].map(
      ([, word]) => word!,
    );
    const word = words.at(-1);
    if (word === undefined || JSON.stringify(request.messages).includes(`write-${word}-`))
      return { content: "FINAL ANSWER: done" };
    this.calls += 1;
    const call = {
      id: `write-${word}-${this.calls}`,
      name: "file_write",
      arguments: { path: "a.txt", content: `${word}\n` },
    } as ToolCall;
    return { content: "", toolCalls: [call] };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const SHIFT_TAB = "\u001b[Z";
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

it.each([
  ["/mode default", ["/mode default\r"]],
  ["another mode and /mode default", ["/mode plan\r", "/mode default\r"]],
  ["Shift+Tab, back to the mode that asks", [SHIFT_TAB, SHIFT_TAB, SHIFT_TAB]],
  ["/approve clear", ["/approve clear\r"]],
])(
  "ends with %s",
  async (_name, inputs) => {
    const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-mode-default-")));
    const workspace = path.join(folder, "shop");
    vi.stubEnv("OMEGA_HOME", path.join(folder, "omega"));
    ends.push(
      () => rmSync(folder, { recursive: true, force: true }),
      () => vi.unstubAllEnvs(),
    );
    execFileSync("git", ["init", "--quiet", workspace]);
    const file = path.join(workspace, "a.txt");
    writeFileSync(file, "none\n");
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "ceremony",
      env: process.env,
    });
    const controller = createLiveTuiController({
      io: {
        provider: new Writes(),
        memory: new InMemoryMemoryStore(),
        workspace,
        env: process.env,
      },
      args: ["--model", "fixture", "--session", "mode", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    ends.push(() => controller.stop());
    let cards = 0;
    let ready = false;
    let settled = 0;
    const counted = Object.create(controller) as ChatTuiController;
    counted.start = (handlers: TuiEventHandlers) =>
      controller.start({
        ...handlers,
        onApproval: (request) => {
          cards += 1;
          handlers.onApproval(request);
        },
        onStatus: (status) => {
          handlers.onStatus(status);
          ready ||= status.sessionReady === true;
          if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
        },
      });
    const ui = render(
      <ChatApp
        controller={counted}
        initialStatus={{ model: "fixture", busy: false, statusLabel: "ready" } as TuiStatus}
        columns={120}
      />,
    );
    const send = async (text: string): Promise<void> => {
      for (const sign of text.startsWith("\u001b") ? [text] : text) {
        ui.stdin.write(sign);
        await pause(15);
      }
      await pause(400);
    };
    const text = (): string => readFileSync(file, "utf8");
    await vi.waitFor(() => expect(ready).toBe(true), { timeout: 30_000 });

    await send("change one\r");
    await vi.waitFor(() => expect(cards).toBe(1), { timeout: 30_000 });
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("all edits"), { timeout: 5_000 });
    await pause(700);
    await send("2"); // it marks that line, and an Enter chooses it once the mark has stood there for a second
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("Enter: yes, and all edits"), {
      timeout: 5_000,
    });
    await pause(1_100);
    expect(text()).toBe("none\n");
    await send("\r");
    await vi.waitFor(() => expect(text()).toBe("one\n"), { timeout: 10_000 });
    await vi.waitFor(() => expect(settled).toBe(1), { timeout: 20_000 });
    await send("change two\r");
    await vi.waitFor(() => expect(text()).toBe("two\n"), { timeout: 20_000 });
    await vi.waitFor(() => expect(settled).toBe(2), { timeout: 20_000 });
    expect(cards).toBe(1);

    for (const input of inputs) await send(input);
    if (!inputs[0]!.startsWith("/approve"))
      expect(ui.lastFrame()?.replace(/\s+/gu, " ")).toMatch(
        /Your yes to "edits, new files and renames in .*" no longer counts\./u,
      );
    await send("change three\r");
    await vi.waitFor(() => expect(cards).toBe(2), { timeout: 20_000 });
    expect(text()).toBe("two\n");
  },
  120_000,
);
