import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, InMemoryDurableRunStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { SocietyTree } from "../../society/contract.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus, TuiTool } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

class FixtureP implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly out: string) {}
  async generate(): Promise<{ content: string }> { return { content: this.out }; }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: this.out };
  }
}

function collector() {
  const deltas: string[] = []; const messages: TuiMessage[] = []; const status: Partial<TuiStatus>[] = [];
  const trees: (SocietyTree | undefined)[] = []; const tools: TuiTool[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m), onStreamDelta: (t) => deltas.push(t), onStreamEnd: () => {},
    onTool: (t) => tools.push(t), onThinking: () => {}, onStatus: (s) => status.push(s),
    onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: (t) => trees.push(t), onExit: () => {}
  };
  return { handlers, deltas, messages, status, trees, tools };
}

describe("AUDIT — DEFECT A under the owner's REAL session state (memory facts present)", () => {
  it("What happened? stays a direct answer even once the session has remembered facts", async () => {
    const memory = new InMemoryMemoryStore();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureP("nothing much"), memory, sessionStore: new InMemoryDurableRunStore(), workspace: process.cwd() },
      args: ["--model", "fixture", "--project", "audit-proj"],
      workspaceRoot: process.cwd()
    });
    await controller.start(c.handlers);
    // The owner HAS memory — this is the same user who asked "What do you remember of me?".
    await controller.rememberUserFact!("The user's name is Tomasz and he runs the Omega project.");
    await controller.rememberUserFact!("The user prefers concise answers without preamble.");
    await controller.rememberUserFact!("The codeword is BLUE-HERON-42.");
    controller.setSocietyElastic?.(true);
    controller.submit("What happened?");
    await vi.waitFor(() => { expect(c.status.length).toBeGreaterThan(2); }, { timeout: 8_000 });
    await new Promise((r) => setTimeout(r, 1500));
    const labels = c.status.map((s) => s.statusLabel).filter((l): l is string => typeof l === "string");
    const fannedOut = labels.some((l) => l.includes("Team starting") || l.includes("assembling a team"));
    const treeCount = c.trees.filter((t) => t?.rootId !== undefined).length;
    const denied = c.messages.some((m) => m.role === "system" && /answered directly/.test(m.text));
    expect(fannedOut, `labels: ${JSON.stringify(labels)}`).toBe(false);
    expect(treeCount).toBe(0);
    expect(denied).toBe(true);
  }, 40000);
});
