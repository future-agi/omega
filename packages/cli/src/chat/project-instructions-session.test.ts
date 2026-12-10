import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, type ModelProvider, type ToolCall } from "@omega/core";
import { InstructionFileEvents, instructionFileCwd } from "./instruction-file-events.js";
import { loadInstructionFiles } from "../instruction-files.js";
import { bindLiveChatSession } from "./session-switch.js";
import { expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

it("attaches rules on the turn after a successful file read or write, not after a failed read", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "omega-instruction-session-"));
  try {
    const workspace = path.join(temp, "repo");
    const rules = path.join(workspace, ".omega", "rules");
    mkdirSync(rules, { recursive: true });
    for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"]) {
      const dir = path.join(temp, key);
      mkdirSync(dir);
      vi.stubEnv(key, dir);
    }
    writeFileSync(path.join(workspace, "AGENTS.md"), "BASE_SESSION_MARKER");
    writeFileSync(path.join(workspace, "input.txt"), "READ_RESULT_MARKER");
    for (const [file, marker] of [["input.txt", "READ_RULE_MARKER"], ["output.txt", "WRITE_RULE_MARKER"], ["missing.txt", "FAILED_RULE_MARKER"]] as const) {
      writeFileSync(path.join(rules, `${file}.md`), `---\npaths: ["${file}"]\n---\n${marker}`);
    }
    const calls: ToolCall[] = [
      { id: "read-input", name: "file_read", arguments: { path: "input.txt" } },
      { id: "write-output", name: "file_write", arguments: { path: "output.txt", content: "Written." } },
      { id: "read-missing", name: "file_read", arguments: { path: "missing.txt" } }
    ];
    const first = "Perform the fixture operations.";
    const next = "Summarize the results.";
    const firstSystems: string[] = [];
    const nextSystems: string[] = [];
    const toolResults: string[] = [];
    const provider: ModelProvider = {
      id: "fixture-instruction-session", supports: ["text"],
      async generate(request) {
        const system = request.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
        const lastUser = request.messages.filter(m => m.role === "user").at(-1)?.content;
        if (system.includes("BASE_SESSION_MARKER") && String(lastUser).includes(next)) {
          nextSystems.push(system);
        } else if (system.includes("BASE_SESSION_MARKER") && String(lastUser).includes(first)) {
          firstSystems.push(system);
          if (firstSystems.length === 1) return { content: "", toolCalls: calls };
          toolResults.push(...request.messages.filter(m => m.role === "tool").map(m => JSON.stringify(m.content)));
        }
        return { content: "Finished." };
      }
    };
    const chat = (lines: readonly string[], ...flags: string[]) => chatCommand(["--no-tui", "--no-onboarding", "--lean", "--model", provider.id, "--trust-directory", "trusted", ...flags], {
      workspace, provider, isTty: false, env: { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR, OMEGA_NO_UPDATE_CHECK: "1" },
      stdout: { write: () => true }, confirm: async request => request.factor === "file_edit",
      stdin: (async function* () { yield* lines; })()
    });
    expect(await chat([first, next, "/exit"])).toBe(0);
    expect(nextSystems.length).toBeGreaterThan(0);
    const beforeContinue = nextSystems.length;
    expect(await chat([next, "/exit"], "--continue")).toBe(0);
    expect(nextSystems.length).toBeGreaterThan(beforeContinue);
    expect(toolResults.join("\n")).toContain("READ_RESULT_MARKER");
    expect(readFileSync(path.join(workspace, "output.txt"), "utf8")).toBe("Written.");
    expect(toolResults.join("\n")).toContain("missing.txt");
    for (const system of firstSystems) expect(system).not.toMatch(/(?:READ|WRITE|FAILED)_RULE_MARKER/);
    for (const system of nextSystems) {
      expect(system).toContain("READ_RULE_MARKER");
      expect(system).toContain("WRITE_RULE_MARKER");
      expect(system).not.toContain("FAILED_RULE_MARKER");
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);

it("persists only executed, successful effective paths for the original workspace", async () => {
  const store = new InMemoryDurableRunStore();
  const record = await store.create({ agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" }, input: { input: "" } });
  const events = new InstructionFileEvents();
  const id = record.sessionId;
  const workspace = path.resolve("original");
  events.restore(id, record, store, workspace);
  const call = { name: "file_read", id: "one", arguments: { path: "requested.txt" } };
  const result = { name: call.name, id: call.id, ok: true };
  await events.record(id, { ...result, content: { path: "binary.txt", ok: false } }, call);
  await events.record(id, { ...result, content: { path: "review.txt" }, metadata: { toolExecuted: false } }, call);
  await events.record(id, { ...result, content: { path: "redirected.txt" } }, call);
  expect(events.touchedPaths).toEqual([]);
  await events.beginTurn(id);
  expect(events.touchedPaths).toEqual(["redirected.txt"]);
  const saved = (await store.get(record.id))!;
  for (const [root, expected] of [[workspace, ["redirected.txt"]], [path.resolve("other"), []]] as const) {
    const resumed = new InstructionFileEvents();
    resumed.restore(id, saved, store, root);
    await resumed.beginTurn(id);
    expect(resumed.touchedPaths).toEqual(expected);
  }

  const peer = new InstructionFileEvents();
  peer.restore(id, record, store, workspace);
  const secondFile = { ...result, content: { path: "second.txt" } };
  vi.spyOn(store, "update").mockRejectedValueOnce(new Error("temporary fixture failure"));
  await peer.record(id, secondFile, call);
  await peer.record(id, secondFile, call);
  const switched = new InstructionFileEvents();
  const other = await store.create({ agent: record.agent, input: { input: "" } });
  switched.restore(other.sessionId, other, store, workspace);
  bindLiveChatSession(store, { sessionId: id, recordId: record.id });
  expect(await switched.beginTurn(id)).toBe(true);
  expect([...switched.touchedPaths].sort()).toEqual(["redirected.txt", "second.txt"]);
});

it.skipIf(process.platform === "win32")("escapes control characters in a withheld rule name before it reaches stderr", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "omega-instruction-stderr-"));
  const writes: string[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    const workspace = path.join(temp, "repo");
    mkdirSync(path.join(workspace, ".omega", "rules"), { recursive: true });
    for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"]) {
      const dir = path.join(temp, key);
      mkdirSync(dir);
      vi.stubEnv(key, dir);
    }
    writeFileSync(path.join(workspace, ".omega", "rules", "plain\u001b[2J\u001b]0;forged\u0007\u009bname.md"), "RULE_BODY");
    const provider: ModelProvider = { id: "fixture-instruction-stderr", supports: ["text"], async generate() { return { content: "Finished." }; } };
    expect(await chatCommand(["--no-tui", "--no-onboarding", "--lean", "--model", provider.id, "--trust-directory", "reduced"], {
      workspace, provider, isTty: false, env: { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR, OMEGA_NO_UPDATE_CHECK: "1" },
      stdout: { write: () => true }, stdin: (async function* () { yield "/exit"; })()
    })).toBe(0);
    const withheld = writes.filter(line => line.includes("not loaded (directory not trusted)"));
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).toContain(".omega/rules/plain\\x1b[2J\\x1b]0;forged\\x07\\x9bname.md");
    expect(withheld[0]!.replace(/\n$/, "")).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  } finally {
    stderr.mockRestore();
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);

it("treats a launch from the physical target of a symlinked workspace as inside it", () => {
  const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-instruction-cwd-")));
  try {
    const target = path.join(temp, "physical");
    mkdirSync(path.join(target, "pkg"), { recursive: true });
    writeFileSync(path.join(target, "pkg", "AGENTS.md"), "FOLDER_NOTE");
    const link = path.join(temp, "linked");
    symlinkSync(target, link, "dir");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(path.join(target, "pkg"));
    try {
      const resolved = instructionFileCwd(link);
      expect(resolved).not.toBe(link);
      const { sources } = loadInstructionFiles({ workspaceRoot: link, cwd: resolved, homeDir: path.join(temp, "home"), trusted: true });
      expect(sources.find(s => s.layer === "folder pkg")).toMatchObject({ content: "FOLDER_NOTE", included: true });
      cwd.mockReturnValue(temp);
      expect(instructionFileCwd(link)).toBe(link);
    } finally {
      cwd.mockRestore();
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
