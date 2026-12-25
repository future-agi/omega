import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ToolCall } from "@omega/core";
import {
  ACP_READ_ONLY_WORKSPACE_TOOL_NAMES,
  AcpServer,
  createOmegaAcpBackend,
} from "./acp-server.js";

/**
 * `omega chat` counts no saved answer in a folder that is not trusted. The agent behind `omega acp` keeps to that rule
 * because it asks the editor nothing: it only reads, in every mode, so there is no answer to save. When it is given a
 * tool that asks, this test turns red: an "Always allow" from the editor must then follow the rule of `omega chat` for
 * a folder that is not trusted, for a saved answer of another folder, and for a linked `.omega`.
 */
const CHANGING_CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["shell", { command: "touch made-by-shell" }],
  ["terminal_exec", { command: "touch", args: ["made-by-terminal"] }],
  ["file_write", { path: "made-by-write.txt", content: "x" }],
  ["file_edit", { path: "guide.md", old_string: "ordinary", new_string: "changed" }],
  ["file_delete", { path: "guide.md" }],
  ["web_fetch", { url: "http://127.0.0.1:9/" }],
];

interface Message {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folderWithSavedAnswers(linked: boolean): {
  readonly base: string;
  readonly root: string;
  readonly sessions: string;
} {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-acp-answers-")));
  created.push(base);
  const root = path.join(base, "workspace");
  const store = linked ? path.join(base, "elsewhere", ".omega") : path.join(root, ".omega");
  mkdirSync(root);
  mkdirSync(store, { recursive: true });
  if (linked) symlinkSync(store, path.join(root, ".omega"), "junction");
  writeFileSync(path.join(root, "guide.md"), "ordinary text");
  const rules = CHANGING_CALLS.map(([name]) => ({ pattern: `tool:${name}` }));
  writeFileSync(path.join(store, "approval-rules.json"), JSON.stringify({ version: 1, rules }));
  return { base, root, sessions: path.join(base, "sessions") };
}

/** Two prompts of one session. The editor answers every question with "Always allow in session". */
async function askForEveryChange(root: string, sessions: string, mode: string) {
  const requests: ModelRequest[] = [];
  const calls: ToolCall[] = [
    ...CHANGING_CALLS.map(([name, args]) => ({ id: name, name, arguments: args })),
    { id: "read", name: "file_read", arguments: { path: "guide.md" } },
    { id: "rules", name: "file_read", arguments: { path: ".omega/approval-rules.json" } },
  ];
  const provider: ModelProvider = {
    id: "acp-fixture-model",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      return request.messages.at(-1)?.role === "tool"
        ? { content: "Done." }
        : { content: "", toolCalls: calls };
    },
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const questions: Message[] = [];
  const status = new Map<string, Set<string>>();
  const waiting = new Map<string | number, (message: Message) => void>();
  const send = (message: Record<string, unknown>) =>
    input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const always = { outcome: { outcome: "selected", optionId: "allow_always" } };
  let rest = "";
  output.on("data", (chunk: Buffer) => {
    rest += chunk.toString("utf8");
    for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
      const line = rest.slice(0, end).trim();
      rest = rest.slice(end + 1);
      if (line.length === 0) continue;
      const message = JSON.parse(line) as Message;
      if (message.method === "session/request_permission") {
        questions.push(message);
        send({ id: message.id, result: always });
      } else if (message.method === "session/update") {
        const update = message.params?.["update"] as {
          sessionUpdate: string;
          toolCallId?: string;
          status?: string;
        };
        if (update.sessionUpdate !== "tool_call_update") continue;
        const seen = status.get(update.toolCallId!) ?? new Set<string>();
        status.set(update.toolCallId!, seen.add(update.status!));
      } else if (message.id !== undefined) waiting.get(message.id)?.(message);
    }
  });
  const server = new AcpServer({
    input,
    output,
    framing: "ndjson",
    backend: createOmegaAcpBackend({ provider, env: { HOME: path.dirname(root) } }),
    sessionDir: sessions,
  });
  server.start();
  const call = async (id: number, method: string, params: Record<string, unknown>) => {
    const answer = new Promise<Message>((resolve) => waiting.set(id, resolve));
    send({ id, method, params });
    const message = await answer;
    expect(message.error).toBeUndefined();
    return message.result ?? {};
  };
  try {
    await call(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await call(2, "session/new", { cwd: root, mcpServers: [], mode });
    send({ id: "nobody-asked", result: always });
    await call(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "Change it." }] });
    await call(4, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Change it again." }],
    });
  } finally {
    server.close();
  }
  return { questions, requests, status };
}

describe("answers of the editor in omega acp", () => {
  for (const linked of [false, true]) {
    for (const mode of ["default", "auto-edit", "full-access"]) {
      it(`asks the editor nothing and changes nothing in ${mode} mode, beside ${linked ? "a linked" : "an own"} .omega with saved answers`, async () => {
        const { base, root, sessions } = folderWithSavedAnswers(linked);
        const { questions, requests, status } = await askForEveryChange(root, sessions, mode);

        expect(questions).toEqual([]);
        expect(requests).toHaveLength(4);
        for (const request of requests) {
          expect(request.tools.map((tool) => tool.name)).toEqual([
            ...ACP_READ_ONLY_WORKSPACE_TOOL_NAMES,
          ]);
        }
        for (const [name] of CHANGING_CALLS)
          expect([name, ...status.get(name)!]).toEqual([name, "failed"]);
        expect([...status.get("read")!]).toEqual(["completed"]);
        expect([...status.get("rules")!]).toEqual(["failed"]);
        expect(readdirSync(root).sort()).toEqual([".omega", "guide.md"]);
        expect(readFileSync(path.join(root, "guide.md"), "utf8")).toBe("ordinary text");
        expect(readdirSync(base).sort()).toEqual([
          ...(linked ? ["elsewhere"] : []),
          "sessions",
          "workspace",
        ]);
        expect(existsSync(sessions)).toBe(true);
        const kept = readdirSync(sessions).map((file) =>
          readFileSync(path.join(sessions, file), "utf8"),
        );
        expect(kept.length).toBeGreaterThan(0);
        expect(kept.join("\n")).not.toContain("allow_always");
      });
    }
  }
});
