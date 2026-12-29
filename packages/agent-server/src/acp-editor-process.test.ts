import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const launcher = path.join(repoRoot, "integrations", "acp", "omega-acp.mjs");

interface Rpc {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
}

/** The model behind the server: each request gets the next answer, streamed as an OpenAI-compatible service does. */
function modelService(answers: readonly object[]): Server {
  let next = 0;
  return createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const delta = answers[next] ?? { content: "Done." };
      next += 1;
      const reason = "tool_calls" in delta ? "tool_calls" : "stop";
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [
        { index: 0, delta: { role: "assistant", ...delta }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: reason },
      ])
        response.write(
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [choice] })}\n\n`,
        );
      response.end("data: [DONE]\n\n");
    });
  });
}

const toolCall = (id: string, name: string, input: object) => ({
  tool_calls: [
    { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } },
  ],
});

/** An editor that starts the server as its own process and speaks one JSON message a line, as JetBrains and Zed do. */
function startEditor(cwd: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [launcher], {
    cwd,
    env: { PATH: process.env["PATH"] ?? "", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const updates: Record<string, unknown>[] = [];
  const questions: Record<string, unknown>[] = [];
  const answers = new Map<string | number, (result: Rpc) => void>();
  const write = (message: object): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Rpc; // a line that is no message fails here
    if (message.method === "session/request_permission") {
      questions.push(message.params?.["toolCall"] as Record<string, unknown>);
      write({
        id: message.id,
        result: { outcome: { outcome: "selected", optionId: "allow_once" } },
      });
    } else if (message.method === "session/update")
      updates.push(message.params?.["update"] as Record<string, unknown>);
    else if (message.id !== undefined) answers.get(message.id)?.(message);
  });
  let id = 0;
  const request = (method: string, params: object): Promise<Rpc> =>
    new Promise((resolve, reject) => {
      id += 1;
      answers.set(id, resolve);
      child.once("exit", () => reject(new Error(`the server ended before it answered ${method}`)));
      write({ id, method, params });
    });
  return { child, updates, questions, request };
}

describe("an editor that starts the ACP server as a process", () => {
  let base: string;
  let root: string;
  let service: Server;
  const children: ReturnType<typeof startEditor>["child"][] = [];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-acp-process-")));
    root = path.join(base, "workspace");
    mkdirSync(root);
    writeFileSync(path.join(root, "app.txt"), "hello\n");
  });

  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    await new Promise((resolve) => service.close(resolve));
    rmSync(base, { recursive: true, force: true });
  });

  it("edits a file and runs a command after a yes to each, and finds the session after a restart", async () => {
    service = modelService([
      toolCall("t1", "edit_file", {
        path: "app.txt",
        oldString: "hello",
        newString: "hello omega",
      }),
      toolCall("t2", "shell", { command: "cat app.txt" }),
      { content: "The greeting is changed." },
    ]);
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const env = {
      HOME: base,
      OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`,
      OMEGA_MODEL_API_KEY: "test-key",
      OMEGA_MODEL: "fixture-model",
      OMEGA_TELEMETRY: "0",
    };
    const editor = startEditor(root, env);
    children.push(editor.child);
    const { result } = await editor.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });
    expect(result?.["protocolVersion"]).toBe(1);
    const created = await editor.request("session/new", { cwd: root, mcpServers: [] });
    const sessionId = created.result?.["sessionId"];
    const turn = await editor.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Greet omega and show me the file." }],
    });
    expect(turn.result?.["stopReason"]).toBe("end_turn");
    expect(readFileSync(path.join(root, "app.txt"), "utf8")).toBe("hello omega\n");
    expect(editor.questions.map(({ title, kind }) => [title, kind])).toEqual([
      ["Edit app.txt", "edit"],
      ["cat app.txt", "execute"],
    ]);
    expect(JSON.stringify(editor.updates)).toContain("The greeting is changed.");
    const ended = new Promise((resolve) => editor.child.once("exit", resolve));
    await editor.request("shutdown", {});
    await ended;

    const again = startEditor(root, env);
    children.push(again.child);
    await again.request("initialize", { protocolVersion: 1 });
    const loaded = await again.request("session/load", { sessionId, cwd: root, mcpServers: [] });
    expect(loaded.result?.["sessionId"]).toBe(sessionId);
    expect(JSON.stringify(again.updates)).toContain("The greeting is changed.");
  }, 60_000);
});
