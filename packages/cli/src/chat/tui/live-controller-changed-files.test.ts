import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, type ToolCall } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const SIDE_AGENTS = [
  "harness-skeptic",
  "omega-executed-spec-verifier",
  "chat-model-skeptic-verifier",
];

describe("a message after a file that was read has changed", () => {
  let workspace: string;
  let controller: ChatTuiController | undefined;
  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-changed-file-"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
    for (const [name, value] of Object.entries(env())) vi.stubEnv(name, value);
  });
  afterEach(async () => {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
    controller = undefined;
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const env = () => ({
    HOME: workspace,
    OMEGA_HOME: path.join(workspace, ".omega"),
    OMEGA_BRAIN_DIR: path.join(workspace, "brain"),
  });

  /** The model reads prices.txt for the first message; `between` runs before the second. What the second request ends with. */
  async function secondRequest(
    between: () => Promise<void>,
  ): Promise<{ readonly asked: unknown; readonly all: string }> {
    const file = path.join(workspace, "prices.txt");
    await writeFile(file, "tea 3\n");
    const requests: {
      readonly messages: readonly { readonly role: string; readonly content: unknown }[];
    }[] = [];
    const look: ToolCall = { id: "read-1", name: "file_read", arguments: { path: "prices.txt" } };
    const provider = functionModel({
      id: "fixture",
      stream: true,
      respond(request) {
        if (SIDE_AGENTS.includes(request.agent.id)) return "VERDICT: CORRECT";
        requests.push(request as never);
        return requests.length === 1 ? { toolCalls: [look] } : "Tea.";
      },
    });
    const status: Partial<TuiStatus>[] = [];
    const nothing = () => {};
    const handlers: TuiEventHandlers = {
      onMessage: nothing,
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onStatus: (item) => status.push(item),
      onApproval: (request) => controller?.resolveApproval(request.id, "once"),
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    };
    controller = createLiveTuiController({
      io: { provider, sessionStore: new InMemoryDurableRunStore(), workspace, env: env() },
      args: [
        "--model",
        "fixture",
        "--brain-dir",
        path.join(workspace, "brain"),
        "--no-society-auto",
      ],
      workspaceRoot: workspace,
    });
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    const settled = (count: number) =>
      vi.waitFor(
        () => expect(status.filter((item) => item.settledTurn === true).length).toBe(count),
        { timeout: 30_000 },
      );
    controller.submit("What is the cheapest thing in prices.txt?");
    await settled(1);
    await between();
    controller.submit("And what is the cheapest thing now?");
    await settled(2);
    const last = requests.at(-1)!;
    return {
      asked: last.messages.filter(({ role }) => role === "user").at(-1)?.content,
      all: JSON.stringify(last),
    };
  }

  it("names the file right before the person's words", async () => {
    const { asked } = await secondRequest(async () => {
      const file = path.join(workspace, "prices.txt");
      await writeFile(file, `${await readFile(file, "utf8")}nails 1\n`);
      await utimes(file, 1_800_000_000, 1_800_000_000);
    });
    expect(asked).toBe(
      "Changed since you read them in this chat: prices.txt. Read them again before you answer from them.\n\nAnd what is the cheapest thing now?",
    );
  }, 60_000);

  it("is sent as it was written when nothing changed", async () => {
    const { asked, all } = await secondRequest(async () => {});
    expect(asked).toBe("And what is the cheapest thing now?");
    expect(all).not.toContain("Changed since you read");
  }, 60_000);
});
