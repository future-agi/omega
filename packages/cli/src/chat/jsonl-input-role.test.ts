import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

const cleanup: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function pipe(messages: readonly object[]) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-jsonl-role-"));
  cleanup.push(home);
  const provider: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const code = await chatCommand(
    ["--model", "gpt-4o", "--json", "--lean", "--input-format", "jsonl", "--workspace", home],
    {
      stdin: (async function* () {
        for (const message of messages) yield `${JSON.stringify(message)}\n`;
      })(),
      stdout: {
        isTTY: false,
        write: (chunk: string) => {
          stdout += chunk;
          return true;
        },
      },
      provider,
      env: { ...process.env, OMEGA_HOME: home, HOME: home },
    },
  );
  const records = stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  return { code, stderr, records, inputs: records.flatMap((record) => record.input ?? []) };
}

describe("omega chat --input-format jsonl roles", () => {
  it.each(["assistant", "system", "tool"])(
    "sends a %s line as the user's own, as 1.9 did, and says so once",
    async (role) => {
      const run = await pipe([
        { role: "user", content: "a" },
        { role, content: "b" },
        { role, content: "c" },
      ]);
      expect(run).toMatchObject({ code: 0, inputs: ["a", "b", "c"] });
      expect(run.stderr.split("omega chat: input line ")).toHaveLength(2);
      expect(run.stderr).toContain(
        `omega chat: input line 2 has the role "${role}", and its text was sent as the user's own`,
      );
      expect(run.stderr).toContain('Write {"role":"user","content":"..."}.');
    },
  );

  it("sends user lines and lines with no role", async () => {
    const run = await pipe([
      { role: "user", content: [{ text: "a" }] },
      { content: "b" },
      { role: "User", content: "c" },
    ]);
    expect(run).toMatchObject({ code: 0, inputs: ["a", "b", "c"] });
    expect(run.stderr).not.toContain("has the role");
  });
});
