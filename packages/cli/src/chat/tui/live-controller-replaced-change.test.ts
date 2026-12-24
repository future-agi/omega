import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryDurableRunStore, type ToolCall } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/** Another chat, or an editor, can change a file between this chat's read and its whole-file write. The write replaces that change, so the person is told. */

const SIDE_AGENTS = [
  "harness-skeptic",
  "omega-executed-spec-verifier",
  "chat-model-skeptic-verifier",
];
const SKEPTIC =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

describe("the TUI line when a whole-file write replaced a change this chat had not seen", () => {
  let workspace: string;
  let controller: ChatTuiController | undefined;
  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-replaced-"));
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

  /** One turn: the model reads the file, `between` runs, and the model writes the whole file. */
  async function readThenWrite(between: () => void) {
    await writeFile(path.join(workspace, "notes.txt"), "one\ntwo\n");
    const requests: string[] = [];
    const calls: readonly ToolCall[] = [
      { id: "read-1", name: "file_read", arguments: { path: "notes.txt" } },
      {
        id: "write-1",
        name: "file_write",
        arguments: { path: "notes.txt", content: "one\nTWO\n" },
      },
    ];
    let next = 0;
    const provider = functionModel({
      id: "fixture",
      stream: true,
      respond(request) {
        if (SIDE_AGENTS.includes(request.agent.id)) return SKEPTIC;
        requests.push(JSON.stringify(request));
        if (next >= calls.length) return "Done.";
        if (next === 1) between();
        next += 1;
        return { toolCalls: [calls[next - 1]!] };
      },
    });
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (item) => status.push(item),
      onApproval: (request) => controller?.resolveApproval(request.id, "once"),
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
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
    controller.submit("Write TWO in notes.txt.");
    await vi.waitFor(
      () => expect(status.filter((item) => item.settledTurn === true).length).toBe(1),
      { timeout: 30_000 },
    );
    expect(await readFile(path.join(workspace, "notes.txt"), "utf8")).toBe("one\nTWO\n");
    return {
      told: messages
        .filter(
          (message) => message.role === "system" && message.text.includes("had changed since"),
        )
        .map((message) => message.text),
      modelTold: requests.some((request) => request.includes("changedSinceRead")),
    };
  }

  it("says which file it was, once, and the model is told too", async () => {
    const { told, modelTold } = await readThenWrite(() =>
      writeFileSync(path.join(workspace, "notes.txt"), "one\ntwo\nfrom another chat\n"),
    );
    expect(told).toEqual([
      "notes.txt had changed since this chat last read it, for example in another chat. This write replaced that version. The lines it removed are on its card, only the first ones when there are many.",
    ]);
    expect(modelTold).toBe(true);
  }, 60_000);

  it("says nothing when nobody else changed the file", async () => {
    expect(await readThenWrite(() => {})).toEqual({ told: [], modelTold: false });
  }, 60_000);
});
