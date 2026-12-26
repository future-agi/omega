/** `/approve revoke <words>` ends the yes that covers a command in the full-screen chat, however it was given. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

/** Each message "round WORD" runs the command once. */
class Runs implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private calls = 0;
  /** The rounds whose command has run. */
  readonly ran = new Set<string>();
  constructor(private readonly command: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (/skeptic|verifier|monitor|critic/u.test(request.agent.id))
      return {
        content:
          'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
      };
    const heard = JSON.stringify(request.messages);
    const word = [...heard.matchAll(/round (\w+)/gu)].map(([, found]) => found!).at(-1);
    if (word === undefined || heard.includes(`run-${word}-`)) {
      if (word !== undefined) this.ran.add(word);
      return { content: "FINAL ANSWER: done" };
    }
    this.calls += 1;
    const call = {
      id: `run-${word}-${this.calls}`,
      name: "terminal_exec",
      arguments: { command: this.command },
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

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// In a trusted folder `npm test` runs without a card.
it.each([
  ["a script", "npm test", "reduced"],
  ["one exact line", "chmod 777 a.txt", "trusted"],
] as const)(
  "ends the yes to %s, and other words end nothing",
  async (_name, command, decision) => {
    const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-approve-revoke-")));
    const workspace = path.join(folder, "shop");
    vi.stubEnv("OMEGA_HOME", path.join(folder, "omega"));
    ends.push(
      () => rmSync(folder, { recursive: true, force: true }),
      () => vi.unstubAllEnvs(),
    );
    execFileSync("git", ["init", "--quiet", workspace]);
    writeFileSync(path.join(workspace, "a.txt"), "none\n");
    writeFileSync(path.join(workspace, "package.json"), '{"scripts":{"test":"echo tested"}}\n');
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision,
      sessionId: "ceremony",
      env: process.env,
    });
    const provider = new Runs(command);
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace,
        env: process.env,
      },
      args: ["--model", "fixture", "--session", "s", "--max-retries", "0", "--no-society-auto"],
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
      for (const sign of text) {
        ui.stdin.write(sign);
        await pause(15);
      }
      await pause(400);
    };
    const shows = (text: string | RegExp): Promise<void> =>
      vi.waitFor(() => expect(ui.lastFrame()?.replace(/\s+/gu, " ")).toMatch(text), {
        timeout: 10_000,
      });
    await vi.waitFor(() => expect(ready).toBe(true), { timeout: 30_000 });

    await send("round one\r");
    await vi.waitFor(() => expect(cards).toBe(1), { timeout: 30_000 });
    // How long the yes holds is another thing for a script and for one line, and for a script also where commands are not fenced.
    await shows(/Yes, (?:(?:always )?for )?.+ (?:in this chat|until I close Omega)/u);
    await pause(700);
    // The digit of a yes that holds longer only marks it: Enter gives it once the mark has stood there for a second.
    await send("2");
    await shows(/Enter: yes, (?:(?:always )?for )?.+ (?:in this chat|until I close Omega)/u);
    expect(provider.ran.size).toBe(0);
    await pause(1_100);
    await send("\r");
    // A turn reports once that it is over, and so does a command such as /approve.
    const isOver = (round: string, reports: number): Promise<void> =>
      vi.waitFor(
        () => {
          expect(provider.ran).toContain(round);
          expect(settled).toBeGreaterThanOrEqual(reports);
        },
        { timeout: 30_000 },
      );
    await isOver("one", 1);

    await send("/approve revoke cargo build\r");
    await shows('Nothing was taken back: no yes covers "cargo build".');
    await send("round two\r");
    await isOver("two", 3);
    expect(cards).toBe(1);

    await send(`/approve revoke ${command}\r`);
    await shows(`Your yes to "${command}" no longer counts.`);
    await send("round three\r");
    await vi.waitFor(() => expect(cards).toBe(2), { timeout: 30_000 });
  },
  120_000,
);
