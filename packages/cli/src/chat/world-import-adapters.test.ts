import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  fixtureWorldImportFs,
  nodeWorldImportFs,
  parseMcpServersForTest,
  readWorldImportBundle,
  worldImportHome
} from "./world-import-adapters.js";

const FIXTURE_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "world-import");

describe("readWorldImportBundle — shipped on-disk fixtures (real node fs)", () => {
  it("reads a Hermes world: sessions, instructions, servers", () => {
    const home = path.join(FIXTURE_ROOT, "hermes");
    const bundle = readWorldImportBundle("hermes", nodeWorldImportFs(), home);
    expect(bundle.found).toBe(true);
    // One good session (the broken .json is warned + skipped).
    expect(bundle.sessions.map((s) => s.foreignId)).toEqual(["sess-parser"]);
    const session = bundle.sessions[0]!;
    expect(session.title).toBe("Fix the JSON parser");
    expect(session.createdAt).toBe("2026-06-30T10:15:00.000Z");
    // The system turn is dropped; user/assistant kept in order.
    expect(session.messages).toEqual([
      { role: "user", content: "The parser drops trailing commas. Fix it." },
      { role: "assistant", content: "I found the tokenizer bug in scan.ts and patched the comma handling." },
      { role: "user", content: "Add a test for the empty-array case too." }
    ]);
    expect(session.droppedTurns).toBe(1);
    // Instruction file.
    expect(bundle.instructions.map((i) => i.name)).toContain("AGENTS.md");
    expect(bundle.instructions[0]!.content).toContain("Always run the formatter");
    // MCP servers (stdio + http).
    expect(bundle.servers.map((s) => s.name)).toEqual(["filesystem", "notion"]);
    expect(bundle.servers.find((s) => s.name === "filesystem")).toMatchObject({ command: "mcp-server-filesystem", args: ["/Users/me/code"] });
    expect(bundle.servers.find((s) => s.name === "notion")).toMatchObject({ url: "https://mcp.notion.example/sse", authTokenEnv: "NOTION_TOKEN" });
    // The broken file is surfaced as a non-fatal warning.
    expect(bundle.warnings.some((w) => w.includes("broken.json"))).toBe(true);
  });

  it("reads an OpenClaw world: role aliases, inline instructions, servers", () => {
    const home = path.join(FIXTURE_ROOT, "openclaw");
    const bundle = readWorldImportBundle("openclaw", nodeWorldImportFs(), home);
    expect(bundle.found).toBe(true);
    const session = bundle.sessions[0]!;
    expect(session.foreignId).toBe("chat-openclaw-1");
    // human→user, ai→assistant.
    expect(session.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    // File instruction + the inline openclaw.json instruction.
    expect(bundle.instructions.map((i) => i.name)).toEqual(["OPENCLAW.md", "openclaw.json-instructions"]);
    expect(bundle.instructions.find((i) => i.name === "openclaw.json-instructions")!.content).toContain("Answer concisely");
    expect(bundle.servers.map((s) => s.name)).toEqual(["github"]);
    expect(bundle.servers[0]).toMatchObject({ command: "gh-mcp", args: ["--stdio"] });
  });
});

describe("readWorldImportBundle — in-memory fixture fs", () => {
  it("returns found:false with empty collections for a missing home", () => {
    const fs = fixtureWorldImportFs("/home/.hermes", {});
    const bundle = readWorldImportBundle("hermes", fs, "/nope/.hermes");
    expect(bundle).toMatchObject({ found: false, sessions: [], instructions: [], servers: [] });
  });

  it("skips a session with no user/assistant turns and warns", () => {
    const fs = fixtureWorldImportFs("/h", {
      "sessions/only-system.json": JSON.stringify({ id: "x", messages: [{ role: "system", content: "hi" }] })
    });
    const bundle = readWorldImportBundle("hermes", fs, "/h");
    expect(bundle.found).toBe(true);
    expect(bundle.sessions).toEqual([]);
    expect(bundle.warnings.some((w) => w.includes("no user/assistant"))).toBe(true);
  });

  it("falls back to the file basename when a session has no id", () => {
    const fs = fixtureWorldImportFs("/h", {
      "sessions/abc.json": JSON.stringify({ messages: [{ role: "user", content: "q" }] })
    });
    const bundle = readWorldImportBundle("hermes", fs, "/h");
    expect(bundle.sessions[0]!.foreignId).toBe("abc");
  });

  it("dedupes sessions across sessions/ and history/ by foreignId", () => {
    const fs = fixtureWorldImportFs("/h", {
      "sessions/a.json": JSON.stringify({ id: "dup", messages: [{ role: "user", content: "first" }] }),
      "history/b.json": JSON.stringify({ id: "dup", messages: [{ role: "user", content: "second" }] })
    });
    const bundle = readWorldImportBundle("hermes", fs, "/h");
    expect(bundle.sessions).toHaveLength(1);
    expect(bundle.sessions[0]!.messages[0]!.content).toBe("first");
  });
});

describe("parseMcpServers", () => {
  it("ignores entries with neither command nor url", () => {
    expect(parseMcpServersForTest({ mcpServers: { bad: { note: "x" }, ok: { command: "run" } } }).map((s) => s.name)).toEqual(["ok"]);
  });
  it("returns [] for a non-object", () => {
    expect(parseMcpServersForTest(undefined)).toEqual([]);
    expect(parseMcpServersForTest({ mcpServers: 5 })).toEqual([]);
  });
});

describe("worldImportHome", () => {
  it("honors HOME", () => {
    expect(worldImportHome("hermes", { HOME: "/u/me" } as NodeJS.ProcessEnv)).toBe("/u/me/.hermes");
    expect(worldImportHome("openclaw", { HOME: "/u/me" } as NodeJS.ProcessEnv)).toBe("/u/me/.openclaw");
  });
});
