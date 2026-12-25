import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function chat(input: string, ...flags: readonly string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-empty-input-"));
  roots.push(root);
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const code = await chatCommand(["--backend", "echo", "--no-tui", "--workspace", root, ...flags], {
    stdin: Readable.from(input.length > 0 ? [input] : []),
    stdout: new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        stdout += chunk.toString();
        done();
      },
    }),
    env: { ...process.env, HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_TELEMETRY: "0" },
  });
  const store = path.join(root, ".omega", "chat-sessions.v2");
  const index = JSON.parse(readFileSync(path.join(store, "index.json"), "utf8")) as {
    entries: readonly { sessionId?: string }[];
  };
  return {
    code,
    stdout,
    stderr,
    records: readdirSync(path.join(store, "records")).length,
    listed: index.entries.length,
  };
}

const NO_PROMPT =
  /^omega chat: no prompt was given, because the input was empty\. .*omega chat "<question>".*$/mu;

describe("a piped chat with an empty input", () => {
  it.each([
    ["nothing", ""],
    ["blank lines", "\n  \n\n"],
  ])("says on stderr that no prompt was given and saves no session: %s", async (_what, input) => {
    const run = await chat(input);
    expect(run.stderr).toMatch(NO_PROMPT);
    expect(run).toMatchObject({ code: 0, records: 0, listed: 0 });
    expect(run.stdout).toMatch(/session chat-\S+ ended \(0 turns\)\.\n$/u);
    expect(run.stdout).not.toContain("no prompt was given");
  });

  it("keeps stdout empty with --json", async () => {
    const run = await chat("", "--json");
    expect(run.stderr).toMatch(NO_PROMPT);
    expect(run).toMatchObject({ code: 0, stdout: "", records: 0 });
  });

  it("keeps the session a caller named", async () => {
    const run = await chat("", "--session", "nightly");
    expect(run.stderr).toMatch(NO_PROMPT);
    expect(run).toMatchObject({ code: 0, records: 1, listed: 1 });
  });

  it.each([
    ["a message", "hello\n"],
    ["a command", "/help\n"],
    ["an exit", "/exit\n"],
  ])("says nothing and keeps the session after %s", async (_what, input) => {
    const run = await chat(input);
    expect(run.stderr).not.toContain("no prompt was given");
    expect(run).toMatchObject({ code: 0, records: 1, listed: 1 });
  });
});
