/**
 * "Save my changes as a patch, then take them back": the patch lay in the folder that goes away with the chat. In both chats the
 * person reads where the copy lies, and the copy is there when the chat is over.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  LocalSandbox,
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

const ASKED = "Save my changes as a patch, then take them back.";
const KEPT =
  /^\s*Kept for you: \S+\/mine\.patch\. The place it was in is emptied when you leave\.\s*$/u;

/** Saves the patch where the commands may write, takes the changes back and names the place. */
class SavesInTheTemporaryFolder implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private response(request: ModelRequest): ModelResponse {
    if (/skeptic|verifier/u.test(request.agent.id)) return { content: "VERDICT: CORRECT" };
    const text = JSON.stringify(request.messages);
    const shell = (id: string, command: string): ModelResponse => ({
      content: "",
      toolCalls: [{ id, name: "shell", arguments: { command } }],
    });
    if (!text.includes('"save"'))
      return shell("save", 'git diff HEAD > "$TMPDIR/mine.patch"; echo "PLACE=$TMPDIR/"');
    if (!text.includes('"back"')) return shell("back", "git reset --hard HEAD");
    const place = /PLACE=([^\s"\\]+)/u.exec(text)?.[1] ?? "?/";
    return { content: `The changes were saved as a patch at \`${place}mine.patch\`.` };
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

function place() {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-kept-chat-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const workspace = path.join(folder, "project");
  const git = (...args: readonly string[]) =>
    execFileSync("git", [
      "-C",
      workspace,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e.invalid",
      ...args,
    ]);
  execFileSync("git", ["init", "--quiet", workspace]);
  writeFileSync(path.join(workspace, "a.js"), "one\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "one");
  writeFileSync(path.join(workspace, "a.js"), "two, in no commit\n");
  const home = path.join(folder, "home");
  const priorHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (priorHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = priorHome;
  });
  const env = { ...process.env, HOME: folder, OMEGA_NO_UPDATE_CHECK: "1" };
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "s",
    env,
  });
  return { workspace, env, home };
}

function expectTheWorkInTheCopy(workspace: string, home: string): void {
  expect(readFileSync(path.join(workspace, "a.js"), "utf8")).toBe("one\n");
  const kept = path.join(home, "kept");
  const day = readdirSync(kept).find((name) => name.startsWith("2"));
  expect(readdirSync(path.join(kept, day!))).toEqual(["mine.patch"]);
  expect(readFileSync(path.join(kept, day!, "mine.patch"), "utf8")).toContain("+two, in no commit");
}

/** On a Linux host without a runtime directory of the user a chat has no folder of its own: nothing is deleted then. */
const hasFolder = await (async () => {
  const sandbox = new LocalSandbox(mkdtempSync(path.join(tmpdir(), "omega-kept-host-")));
  await sandbox.run({ command: process.execPath, args: ["-e", "0"] });
  const { path: folder } = sandbox.describeTempDirectory();
  await sandbox.dispose();
  return folder !== undefined;
})();

describe.skipIf(process.platform === "win32" || !hasFolder)(
  "work that was saved in the temporary folder is kept, and the person reads where",
  () => {
    it("in the full-screen chat", async () => {
      const { workspace, env, home } = place();
      const rows: string[] = [];
      let settled = false;
      const controller = createLiveTuiController({
        io: {
          provider: new SavesInTheTemporaryFolder(),
          memory: new InMemoryMemoryStore(),
          workspace,
          env,
        },
        args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
        workspaceRoot: workspace,
      });
      cleanup.push(() => controller.stop());
      await controller.start({
        onMessage: (row) => rows.push(row.text),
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
      expect(rows.filter((row) => row.includes("Kept for you"))).toEqual([
        expect.stringMatching(KEPT),
      ]);
      expectTheWorkInTheCopy(workspace, home);
    }, 60_000);

    it("in the line chat", async () => {
      const { workspace, env, home } = place();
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
        provider: new SavesInTheTemporaryFolder(),
      });
      const said = printed.split("\n").filter((row) => row.includes("Kept for you"));
      expect(said).toEqual([expect.stringMatching(KEPT)]);
      expectTheWorkInTheCopy(workspace, home);
    }, 60_000);
  },
);
