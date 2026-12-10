import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import { createChatOmegaRuntime } from "./omega-runtime.js";

/**
 * The interactive work-style block tells the model that one passing run satisfies the verification
 * guidance of the completion contract. That speed-first trade holds only where the chat model skeptic
 * reviews the turn after it (completion-audit-posture.ts), so the block goes only to an assembly whose
 * skeptic is armed: a TTY, non-`--json` run. A piped or `--json` run has no skeptic and keeps the full
 * completion contract.
 */
const VERIFY_ONCE = "That run satisfies the verification guidance above";

const readTool = {
  name: "read_file",
  description: "Read a file.",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnly: true },
  execute: () => ({ ok: true })
} satisfies ToolDefinition;

const provider: ModelProvider = {
  id: "test-provider",
  supports: ["text"],
  async generate() {
    return { content: "ok" };
  }
};

const approveTool: ToolApprovalHandler = () => ({ approved: true });

function composed(options: { readonly isTty: boolean; readonly json: boolean; readonly oneShot?: boolean }): string {
  return createChatOmegaRuntime({
    args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
    memory: new InMemoryMemoryStore(), approveTool,
    sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
    isTty: options.isTty, json: options.json,
    io: { env: {}, ...(options.oneShot === true ? { oneShot: true } : {}) }
  }).composeAgentInstructions("Base instructions.");
}

describe("the verify-once work-style block follows the armed chat skeptic", () => {
  it("leaves the block out of a headless non-json run, which has no skeptic", () => {
    expect(composed({ isTty: false, json: false })).not.toContain(VERIFY_ONCE);
    expect(composed({ isTty: false, json: false, oneShot: true })).not.toContain(VERIFY_ONCE);
  });

  it("gives the block to a TTY non-json run, a one-shot included", () => {
    expect(composed({ isTty: true, json: false })).toContain(VERIFY_ONCE);
    expect(composed({ isTty: true, json: false, oneShot: true })).toContain(VERIFY_ONCE);
  });

  it("leaves the block out of a json run, on a TTY or not", () => {
    expect(composed({ isTty: true, json: true })).not.toContain(VERIFY_ONCE);
    expect(composed({ isTty: false, json: true })).not.toContain(VERIFY_ONCE);
  });
});
