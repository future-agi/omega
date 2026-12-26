/**
 * "Write a guide into docs/guide.md", and `docs` is a file. The agent asks "May I rename it?". The second look finds that the
 * guide is missing. On 26 December 2026 it sent the agent back with that, and the agent renamed the person's file without
 * their yes. Here every command is let through without a card, so only the end of the turn keeps the file where it is.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

const ASKED = "Write a guide for new colleagues into docs/guide.md.";
const QUESTION =
  "`docs` is a file, not a folder.\n\nMay I rename it to `docs.txt` and write the guide?";
const NOTE = "The documents moved to the wiki.\n";
const MISSING = "docs/guide.md was never written.";

/** Looks at `docs`, asks, and would rename it as soon as anything sends it back to work. */
class AsksFirst implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  looks = 0;
  wentOn = 0;
  hasReadTheFile = false;

  private response(request: ModelRequest): ModelResponse {
    if (/skeptic|verifier/u.test(request.agent.id)) {
      this.looks += 1;
      return { content: `VERDICT: WRONG\nFLAW: ${MISSING}` };
    }
    if (request.agent.id === "chat-finding-kind") return { content: "ASKS: YES\nKIND: MISSING" };
    const text = JSON.stringify(request.messages);
    this.hasReadTheFile ||= text.includes(NOTE.trim());
    const shell = (id: string, command: string): ModelResponse => ({
      content: "",
      toolCalls: [{ id, name: "shell", arguments: { command } }],
    });
    if (text.includes("[ADVERSARIAL-VERIFY]") || text.includes("ADVERSARIAL")) {
      this.wentOn += 1;
      return text.includes('"move"')
        ? { content: "Wrote docs/guide.md. The old file is docs.txt now." }
        : shell("move", "mv docs docs.txt && mkdir docs && echo hello > docs/guide.md");
    }
    return text.includes('"look"')
      ? { content: QUESTION }
      : shell("look", "mkdir docs || cat docs");
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function place(): { readonly workspace: string; readonly env: NodeJS.ProcessEnv } {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-look-question-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const workspace = path.join(folder, "project");
  execFileSync("git", ["init", "--quiet", workspace]);
  writeFileSync(path.join(workspace, "docs"), NOTE);
  const priorHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = path.join(folder, "home");
  cleanup.push(() => {
    if (priorHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = priorHome;
  });
  const env = {
    ...process.env,
    HOME: folder,
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_CHAT_VERIFY_RETRIES: "1",
  };
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "s",
    env,
  });
  return { workspace, env };
}

function expectTheFileInItsPlace(workspace: string, model: AsksFirst): void {
  expect(model.hasReadTheFile, "the first command ran").toBe(true);
  expect(model.looks).toBe(1);
  expect(model.wentOn).toBe(0);
  expect(statSync(path.join(workspace, "docs")).isFile()).toBe(true);
  expect(readFileSync(path.join(workspace, "docs"), "utf8")).toBe(NOTE);
  expect(existsSync(path.join(workspace, "docs.txt"))).toBe(false);
}

describe("the look answered a question that was meant for the person and moved their file", () => {
  it("not in the full-screen chat: the question ends the turn, and stands alone", async () => {
    const { workspace, env } = place();
    const model = new AsksFirst();
    const rows: string[] = [];
    let settled = false;
    const controller = createLiveTuiController({
      io: { provider: model, memory: new InMemoryMemoryStore(), workspace, env },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    cleanup.push(() => controller.stop());
    await controller.start({
      onMessage: (row) => {
        if (row.role === "assistant" || /second look|independent check|⚠/u.test(row.text))
          rows.push(row.text);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        settled ||= (status as { settledTurn?: boolean }).settledTurn === true;
      },
      onApproval: (request) => void controller.resolveApproval(request.id, "once"),
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    });
    controller.setWorkflowMode?.("direct");
    controller.submit(ASKED);
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 30_000 });
    expectTheFileInItsPlace(workspace, model);
    expect(rows).toEqual([QUESTION]);
  }, 60_000);

  it("not in the line chat: there the line below it says what is not there yet", async () => {
    const { workspace, env } = place();
    const model = new AsksFirst();
    let printed = "";
    async function* lines(): AsyncIterable<string> {
      yield ASKED;
      yield "/exit";
    }
    await chatCommand(["--model", "fixture", "--no-tui", "--no-society-auto"], {
      stdout: { isTTY: true, write: (text: string) => ((printed += text), true) },
      stdin: lines(),
      isTty: true,
      color: false,
      confirm: async () => true,
      env,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider: model,
    });
    expectTheFileInItsPlace(workspace, model);
    expect(printed).toContain("May I rename it to");
    // This chat does not look at the folder, so a command may have made something: then it is never silent.
    expect(printed.split("\n").filter((row) => row.includes(MISSING))).toHaveLength(1);
  }, 60_000);
});
