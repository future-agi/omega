import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  MODEL_PROVIDER_OPERATION_DEADLINE_ERROR_CODE,
  type ToolCall,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const dropped = () =>
  Object.assign(new Error("response stream disconnected"), {
    name: "CodexTransportError",
    code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
    phase: "stream",
    replaySafe: false,
    retryable: false,
  });
const tooLong = () =>
  Object.assign(new Error("Provider operation timed out"), {
    code: MODEL_PROVIDER_OPERATION_DEADLINE_ERROR_CODE,
  });

afterEach(() => {
  vi.unstubAllEnvs();
});

/** One turn that reads a file, then gets `error` for every later request: the requests the model got after the tool. */
async function sentAfterTool(maxRetries: string, error: () => Error) {
  const workspace = await mkdtemp(path.join(tmpdir(), "omega-after-tool-"));
  execFileSync("git", ["-C", workspace, "init", "--quiet"]);
  await writeFile(path.join(workspace, "notes.txt"), "read once");
  const env = {
    HOME: workspace,
    OMEGA_HOME: path.join(workspace, ".omega"),
    OMEGA_BRAIN_DIR: path.join(workspace, "brain"),
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  let asked = 0,
    sent = 0;
  const provider = functionModel({
    id: "fixture",
    stream: true,
    respond() {
      asked += 1;
      if (asked > 1) {
        sent += 1;
        return error();
      }
      return {
        toolCalls: [
          { id: "read-1", name: "file_read" as ToolCall["name"], arguments: { path: "notes.txt" } },
        ],
      };
    },
  });
  const messages: TuiMessage[] = [],
    statuses: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env },
    args: [
      "--model",
      "fixture",
      "--dangerously-allow-all-tools",
      "--max-retries",
      maxRetries,
      "--no-society-auto",
    ],
    workspaceRoot: workspace,
  });
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      messages.push(message);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      statuses.push(status);
    },
    onApproval: (request) => {
      controller.resolveApproval(request.id, "once");
    },
    onModelOptions: () => {},
    onExit: () => {},
  };
  try {
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("read notes.txt and tell me what it says");
    await vi.waitFor(
      () => {
        expect(
          statuses.some((status) => status.busy === false && status.settledTurn === true),
        ).toBe(true);
      },
      { timeout: 20_000 },
    );
    return { sent, text: messages.map((message) => message.text).join("\n") };
  } finally {
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
}

describe("--max-retries in the full screen, when the request after a tool fails", () => {
  it.each([
    ["a dropped connection", dropped],
    ["the time limit of one request", tooLong],
  ])(
    "0 asks nothing again after %s, and says the turn failed",
    async (_name, error) => {
      const { sent, text } = await sentAfterTool("0", error);
      expect(sent).toBe(1);
      expect(text).toContain("Message failed");
      expect(text).not.toContain("completed tool results");
    },
    30_000,
  );

  it("1 continues once from the finished tool", async () => {
    const { sent, text } = await sentAfterTool("1", dropped);
    expect(sent).toBe(2);
    expect(text).toContain("recovering from completed tool results");
  }, 30_000);
});
