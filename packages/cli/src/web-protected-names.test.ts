/** `omega web`'s file and search tools refuse the names chat refuses. Each case is one real web turn whose scripted model calls one tool. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createWebChatServer } from "./web-command.js";

let scratch: string;
let root: string;
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-web-names-"));
  root = path.join(scratch, "app");
  vi.stubEnv("HOME", path.join(scratch, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  for (const name of [".env", ".env.local", ".env.example", ".env.local.example"]) {
    mkdirSync(path.join(root, "pkg"), { recursive: true });
    writeFileSync(path.join(root, name), `MARK ${name}\n`);
    writeFileSync(path.join(root, "pkg", name), `MARK pkg/${name}\n`);
  }
  mkdirSync(path.join(root, "pkg/.ssh"));
  writeFileSync(path.join(root, "pkg/.ssh/id"), "MARK pkg/.ssh/id\n");
  mkdirSync(path.join(root, "pkg/.omega"));
  writeFileSync(path.join(root, "pkg/.omega/state.json"), "MARK pkg/.omega/state.json\n");
  mkdirSync(path.join(root, "pkg/.git"));
  writeFileSync(path.join(root, "pkg/.git/HEAD"), "MARK pkg/.git/HEAD\n");
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "s",
    env: process.env,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

/** What the model is handed back for one tool call. */
async function turn(name: string, args: JsonObject): Promise<string> {
  const results: string[] = [];
  const reply = (request: ModelRequest): ModelResponse => {
    const text = JSON.stringify(request.messages);
    if (text.includes("VERDICT:")) return { content: "VERDICT: CORRECT" };
    if (!request.messages.some((message) => message.role === "assistant"))
      return { content: "", toolCalls: [{ id: "c1", name, arguments: args }] };
    for (const message of request.messages)
      if (message.role === "tool") results.push(JSON.stringify(message.content));
    return { content: "done" };
  };
  const provider: ModelProvider = {
    id: "web-names-fixture",
    supports: ["text"],
    generate: async (request) => reply(request),
    async *stream(request) {
      const response = reply(request);
      for (const toolCall of response.toolCalls ?? [])
        yield { kind: "model.stream.tool_call", toolCall };
      yield { kind: "model.stream.completed", response };
    },
  };
  const handle = await createWebChatServer({ provider, workspace: root, env: process.env });
  try {
    const response = await fetch(`${handle.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message: "go", sessionId: "names" }),
    });
    await response.text();
  } finally {
    await handle.close();
  }
  return results.join("\n");
}

describe("omega web and the protected names", () => {
  it("refuses .ssh at any depth, and only the root's own .env", { timeout: 60_000 }, async () => {
    for (const [file, named] of [
      [".env", ".env"],
      ["pkg/.ssh/id", "pkg/.ssh"],
    ] as const) {
      const result = await turn("file_read", { path: file });
      expect(result, file).toContain(`protected path: ${named}`);
      expect(result, file).not.toContain("MARK");
    }
    for (const file of [
      "pkg/.env",
      ".env.local",
      "pkg/.env.example",
      "pkg/.omega/state.json",
      "pkg/.git/HEAD",
    ])
      expect(await turn("file_read", { path: file }), file).toContain(`MARK ${file}`);
    await turn("file_write", { path: "pkg/.env.local", content: "new" });
    expect(readFileSync(path.join(root, "pkg/.env.local"), "utf8")).toBe("new");
    await turn("file_write", { path: "pkg/.git/HEAD", content: "new" });
    expect(readFileSync(path.join(root, "pkg/.git/HEAD"), "utf8")).toBe("MARK pkg/.git/HEAD\n");
    const found = await turn("grep", {
      pattern: "MARK",
      includeHidden: true,
      includeIgnored: true,
    });
    for (const file of [".env.local", "pkg/.env", "pkg/.env.example"])
      expect(found).toContain(`MARK ${file}`);
    expect(found).not.toMatch(/MARK (?:\.env\\|pkg\/\.ssh)/u);
  });
});
