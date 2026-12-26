import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHttpWebFetchPort, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent, type ToolCall } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createWebChatServer } from "./web-command.js";

const scratchDirs: string[] = [];
const marker = "synthetic-web-shell-marker.txt";
const shellCall: ToolCall = {
  id: "fixture-shell",
  name: "shell" as ToolCall["name"],
  arguments: { command: `touch ${marker}` }
};
const lowRiskShellCall: ToolCall = {
  id: "fixture-shell-low-risk",
  name: "shell" as ToolCall["name"],
  arguments: { command: "echo synthetic-web-shell-ok" }
};
/** The only destination here: a server of this file on 127.0.0.1 that notes each request. No look-up, nothing leaves the computer. */
const requests: string[] = [];
const destination = createServer((request, response) => {
  requests.push(request.url ?? "");
  response.end("synthetic-web-page");
});
const fetchCall = (): ToolCall => ({
  id: "fixture-fetch",
  name: "web_fetch" as ToolCall["name"],
  arguments: { url: `http://127.0.0.1:${(destination.address() as AddressInfo).port}/synthetic-web-probe` }
});
/** `web_fetch` refuses this computer by itself, before anybody is asked. With this setting it may open the server, as it may open a public address. */
const OPENED = { webFetchAllowCidrs: ["127.0.0.1/32"] };

beforeAll(async () => {
  await new Promise<void>((done) => destination.listen(0, "127.0.0.1", done));
});
afterAll(async () => {
  await new Promise<void>((done) => destination.close(() => { done(); }));
});
afterEach(() => {
  requests.length = 0;
  vi.unstubAllEnvs();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class ScriptedProvider implements ModelProvider {
  readonly id = "web-undecided-fixture";
  readonly supports = ["text"] as const;
  readonly toolMessages = new Map<string, string>();

  constructor(private readonly calls: readonly ToolCall[]) {}

  private reply(request: ModelRequest): ModelResponse {
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const text = typeof lastUser?.content === "string"
      ? lastUser.content
      : lastUser?.content.map((part) => part.type === "text" ? part.text : "").join("") ?? "";
    if (text.includes("VERDICT:")) return { content: "VERDICT: CORRECT" };
    for (const message of request.messages) {
      if (message.role === "tool" && message.toolCallId !== undefined) {
        this.toolMessages.set(message.toolCallId, typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      }
    }
    if (request.messages.some((message) => message.role === "assistant")) return { content: "Fixture complete." };
    return { content: "", toolCalls: [...this.calls] };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

async function webTurn(trust: "trusted" | undefined, calls: readonly ToolCall[], settings: Partial<typeof OPENED> = {}) {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-web-undecided-"));
  scratchDirs.push(scratch);
  const workspace = mkdtempSync(path.join(scratch, "workspace-"));
  const env = { OMEGA_HOME: mkdtempSync(path.join(scratch, "home-")) };
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
  if (trust === "trusted") {
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: trust, sessionId: "ceremony", env });
  }

  const provider = new ScriptedProvider(calls);
  const stderr: string[] = [];
  const capture = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(Buffer.from(chunk).toString("utf8"));
    return true;
  });
  const server = await createWebChatServer({ workspace, env, provider, toolSelection: "shell,web_fetch", ...settings })
    .finally(() => { capture.mockRestore(); });
  try {
    const response = await fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: server.cookie },
      body: JSON.stringify({ message: "Run the fixture tools.", sessionId: "web-trust-fixture" })
    });
    await response.text();
    expect(response.status).toBe(200);
    return {
      notice: stderr.join(""),
      toolMessages: provider.toolMessages,
      shellRan: existsSync(path.join(workspace, marker))
    };
  } finally {
    await server.close();
  }
}

describe("omega web directory trust", () => {
  it("an undecided directory reports reduced trust and refuses network reads and shell commands", async () => {
    const turn = await webTurn(undefined, [fetchCall(), shellCall], OPENED);
    expect(turn.toolMessages.get("fixture-fetch")).toContain('"approval":"rejected"');
    expect(turn.toolMessages.get("fixture-fetch")).toContain("REDUCED (directory trust), and web_fetch is not a read-only action");
    expect(requests).toEqual([]);
    expect(turn.toolMessages.get(shellCall.id)).toContain("REDUCED (directory trust), and shell is not a read-only action");
    expect(turn.shellRan).toBe(false);
    expect(turn.notice).toContain("omega web: this directory is running REDUCED (directory trust)");
  }, 60_000);

  it("an address of this computer that no setting opens: the tool refuses it by itself, and nothing is sent", async () => {
    const turn = await webTurn(undefined, [fetchCall(), shellCall]);
    expect(turn.toolMessages.get("fixture-fetch")).toContain("web_fetch failed: Refusing a non-public web destination.");
    expect(turn.toolMessages.get("fixture-fetch")).not.toContain('"approval"');
    expect(requests).toEqual([]);
    expect(turn.toolMessages.get(shellCall.id)).toContain("REDUCED (directory trust), and shell is not a read-only action");
    expect(turn.shellRan).toBe(false);
  }, 60_000);

  it("control: with the same setting web_fetch itself reaches the server, so a request would be seen here", async () => {
    const { arguments: args } = fetchCall();
    const port = createHttpWebFetchPort({ env: {}, allowCidrs: OPENED.webFetchAllowCidrs });
    expect(JSON.stringify(await port.fetchPage(args["url"] as string))).toContain("synthetic-web-page");
    expect(requests).toEqual(["/synthetic-web-probe"]);
  }, 60_000);

  it("control: a trusted directory runs a low-risk shell command unattended", async () => {
    const turn = await webTurn("trusted", [lowRiskShellCall]);
    const toolMessage = turn.toolMessages.get(lowRiskShellCall.id) ?? "";
    expect(toolMessage).toContain("synthetic-web-shell-ok");
    expect(toolMessage).not.toContain('"approval":"rejected"');
    expect(turn.notice).not.toContain("omega web: this directory is running REDUCED (directory trust)");
  }, 60_000);
});
