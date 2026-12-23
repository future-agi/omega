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
  it("refuses them at any depth, and reads the templates", { timeout: 60_000 }, async () => {
    for (const [file, named] of [
      [".env", ".env"],
      ["pkg/.env", "pkg/.env"],
      ["pkg/.env.local", "pkg/.env.local"],
      [".env.local", ".env.local"],
      ["pkg/.ssh/id", "pkg/.ssh"],
    ] as const) {
      const result = await turn("file_read", { path: file });
      expect(result, file).toContain(`protected path: ${named}`);
      expect(result, file).not.toContain("MARK");
    }
    expect(await turn("file_read", { path: "pkg/.env.example" })).toContain(
      "MARK pkg/.env.example",
    );
    const written = await turn("file_write", { path: "pkg/.env.local", content: "new" });
    expect(written).toContain("protected path: pkg/.env.local");
    expect(readFileSync(path.join(root, "pkg/.env.local"), "utf8")).toBe("MARK pkg/.env.local\n");
    for (const file of ["pkg/.omega/state.json", "pkg/.git/HEAD"])
      expect(await turn("file_read", { path: file }), file).toContain(`MARK ${file}`);
    await turn("file_write", { path: "pkg/.git/HEAD", content: "new" });
    expect(readFileSync(path.join(root, "pkg/.git/HEAD"), "utf8")).toBe("MARK pkg/.git/HEAD\n");
    const found = await turn("grep", {
      pattern: "MARK",
      includeHidden: true,
      includeIgnored: true,
    });
    for (const file of [".env.example", "pkg/.env.example", "pkg/.env.local.example"])
      expect(found).toContain(`MARK ${file}`);
    expect(found).not.toMatch(/MARK (?:pkg\/)?\.env(?:\.local)?\\/u);
  });

  it("reads what the person lists in their own settings", { timeout: 60_000 }, async () => {
    mkdirSync(path.join(scratch, "omega-home"), { recursive: true });
    writeFileSync(
      path.join(scratch, "omega-home/config.json"),
      JSON.stringify({ sandbox: { allowRead: ["pkg/.env"] } }),
    );
    expect(await turn("file_read", { path: "pkg/.env" })).toContain("MARK pkg/.env");
    expect(await turn("file_write", { path: "pkg/.env", content: "new" })).toContain(
      "protected path: pkg/.env",
    );
    expect(await turn("file_read", { path: "pkg/.env.local" })).toContain("sandbox");
    expect(readFileSync(path.join(root, "pkg/.env"), "utf8")).toBe("MARK pkg/.env\n");
    writeFileSync(
      path.join(scratch, "omega-home/config.json"),
      JSON.stringify({ sandbox: { allowRead: [".env.local"] } }),
    );
    expect(await turn("shell", { command: "cat .env.local" })).toContain("MARK .env.local");
    for (const command of [
      "cat .env",
      "cat .en?",
      "cat .env.local .env",
      "cat .env*",
      "mv .env.local x",
    ])
      expect(await turn("shell", { command }), command).toContain("protected path: .env");
    // An entry that names no protected file leaves the check of the line's text as it is.
    writeFileSync(
      path.join(scratch, "omega-home/config.json"),
      JSON.stringify({ sandbox: { allowRead: ["docs/.env.example", "a/.github/x"] } }),
    );
    for (const command of ["echo .env", "echo .git"])
      expect(await turn("shell", { command }), command).toContain("forbid");
  });
});
