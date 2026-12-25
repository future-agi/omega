import { storableSessionName } from "./chat/session-name.js";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerLiveSession } from "./chat/live-sessions.js";
import { openChatSessionStore } from "./chat/session-controls.js";
import { fileTuiInputHistoryStore, tuiInputHistoryFilePath } from "./chat/tui/input-history-store.js";
import { sessionsCommand } from "./sessions-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function capture() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (text: string) => { out += text; return true; } },
    stderr: { write: (text: string) => { err += text; return true; } },
    out: () => out,
    err: () => err
  };
}

describe("omega sessions", () => {
  it("imports a sample history into this folder's chat sessions", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-cmd-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const dir = path.join(root, "home", ".codex", "sessions", "2026", "12", "02");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "rollout-1.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "cx-1", cwd: workspace } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } })
    ].join("\n"));
    const io = capture();
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    expect(await sessionsCommand(["import", "--from", "codex", "--home", path.join(root, "home"), "--workspace", workspace, "--json"], { ...io, env })).toBe(0);
    const receipt = JSON.parse(io.out().trim()) as { sessionsImport: { landed: Array<{ sessionId: string; outcome: string }> } };
    expect(receipt.sessionsImport.landed).toEqual([expect.objectContaining({ sessionId: "import-codex-cx-1", outcome: "imported" })]);
  });

  it("rm permanently removes a saved session and its prompts", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-rm-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    const store = openChatSessionStore([], workspace, { notify: () => {} }, env);
    await store.create({
      agent: { id: "omega-chat", name: "Omega", instructions: "test", model: "fixture", sandbox: { mode: "none" } },
      input: { input: "", sessionId: "rm-me", workspaceId: path.basename(workspace) },
      metadata: { chatSessionId: "rm-me", projectId: path.basename(workspace), transcript: [{ role: "user", content: "sensitive prompt" }] }
    });
    const inputHistory = fileTuiInputHistoryStore(tuiInputHistoryFilePath(env));
    inputHistory.append("keep this");
    inputHistory.append("sensitive prompt");
    const memoryFile = path.join(workspace, ".omega", "chat-memory.json");
    writeFileSync(memoryFile, "{}");
    const io = capture();
    expect(await sessionsCommand(["rm", "rm-me", "--confirm", "--workspace", workspace, "--json"], { ...io, env, workspace })).toBe(0);
    // It leaves the project's memory, which holds chat turns, and says so.
    expect(JSON.parse(io.out()).sessionDelete).toMatchObject({ ok: true, sessionId: "rm-me", stillThere: [`project memory, with the chat turns it keeps (${memoryFile}; omega memory delete <id> --erase --store <that file> removes one)`] });
    expect(await store.list()).toEqual([]);
    expect(fileTuiInputHistoryStore(tuiInputHistoryFilePath(env)).load()).toEqual(["keep this"]);
  });

  it("rm of a session the folder does not have writes nothing there", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-rm-none-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace);
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    const io = capture();
    expect(await sessionsCommand(["rm", "nobody", "--confirm", "--workspace", workspace], { ...io, env, workspace })).not.toBe(0);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it("rm finds a session that a chat saved under --project, and asks when two projects hold it", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-rm-project-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    const store = openChatSessionStore([], workspace, { notify: () => {} }, env);
    const save = (id: string, projectId: string) => store.create({
      agent: { id: "omega-chat", name: "Omega", instructions: "test", model: "fixture", sandbox: { mode: "none" } },
      input: { input: "", sessionId: id, workspaceId: projectId },
      metadata: { chatSessionId: id, projectId, transcript: [{ role: "user", content: `prompt of ${id} in ${projectId}` }] }
    });
    const left = async () => (await openChatSessionStore([], workspace, { notify: () => {} }, env).list()).map((record) => `${String(record.metadata?.chatSessionId)}@${String(record.metadata?.projectId)}`).sort();
    const rm = async (id: string) => {
      const io = capture();
      return { code: await sessionsCommand(["rm", id, "--confirm", "--workspace", workspace], { ...io, env, workspace }), out: io.out() };
    };
    await save("named", "billing");
    await save("both", path.basename(workspace));
    await save("both", "billing");
    await save("twice", "billing");
    await save("twice", "search");
    expect(await rm("named")).toMatchObject({ code: 0, out: expect.stringContaining("deleted session named") });
    expect((await rm("both")).code).toBe(0);
    expect(await left(), "the folder's own project goes first").toEqual(["both@billing", "twice@billing", "twice@search"]);
    const asked = await rm("twice");
    expect(asked.code).toBe(1);
    expect(asked.out).toContain("session twice is saved in 2 projects here: billing, search. Nothing was erased.");
    expect(await left()).toEqual(["both@billing", "twice@billing", "twice@search"]);
  });

  it("rm refuses a session that is open in a running chat", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-rm-open-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    const store = openChatSessionStore([], workspace, { notify: () => {} }, env);
    await store.create({
      agent: { id: "omega-chat", name: "Omega", instructions: "test", model: "fixture", sandbox: { mode: "none" } },
      input: { input: "", sessionId: "open-one", workspaceId: path.basename(workspace) },
      metadata: { chatSessionId: "open-one", projectId: path.basename(workspace), transcript: [{ role: "user", content: "hello" }] }
    });
    // The parent process stands in for the other chat: it is running, and it is not this one.
    const live = registerLiveSession({ sessionId: "open-one", workspace, surface: "fullscreen", env, pid: process.ppid });
    const rm = async (...flags: string[]) => {
      const io = capture();
      const code = await sessionsCommand(["rm", "open-one", "--confirm", "--workspace", workspace, ...flags], { ...io, env, workspace });
      return { code, out: io.out() };
    };
    expect(await rm()).toMatchObject({ code: 1, out: expect.stringContaining("is open in a running chat") });
    const json = await rm("--json");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out).sessionDelete).toEqual({ ok: false, sessionId: "open-one", reason: "open_in_a_chat", pid: process.ppid });
    expect(await store.list()).toHaveLength(1);
    live.close();
    expect((await rm()).code).toBe(0);
    expect(await store.list()).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("rm says so when the session's prompts could not be removed", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-rm-kept-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    const store = openChatSessionStore([], workspace, { notify: () => {} }, env);
    for (const id of ["rm-text", "rm-json"]) {
      await store.create({
        agent: { id: "omega-chat", name: "Omega", instructions: "test", model: "fixture", sandbox: { mode: "none" } },
        input: { input: "", sessionId: id, workspaceId: path.basename(workspace) },
        metadata: { chatSessionId: id, projectId: path.basename(workspace), transcript: [{ role: "user", content: "sensitive prompt" }] }
      });
    }
    const historyFile = tuiInputHistoryFilePath(env);
    fileTuiInputHistoryStore(historyFile).append("sensitive prompt");
    chmodSync(env.OMEGA_HOME, 0o500);
    try {
      const text = capture();
      expect(await sessionsCommand(["rm", "rm-text", "--confirm", "--workspace", workspace], { ...text, env, workspace })).toBe(1);
      expect(text.out()).toContain(`its prompts are still in the prompt history: ${historyFile} could not be changed`);
      const json = capture();
      expect(await sessionsCommand(["rm", "rm-json", "--confirm", "--workspace", workspace, "--json"], { ...json, env, workspace })).toBe(1);
      expect(JSON.parse(json.out()).sessionDelete).toMatchObject({ ok: false, promptsKept: true, removed: 1, verified: 1 });
      expect(await store.list()).toEqual([]);
      expect(fileTuiInputHistoryStore(historyFile).load()).toEqual(["sensitive prompt"]);
    } finally {
      chmodSync(env.OMEGA_HOME, 0o700);
    }
  });

  it("lists running sessions with --live", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-live-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const live = registerLiveSession({ sessionId: "chat-live", workspace: "/w", surface: "line", env, pid: process.pid });
    const io = capture();
    expect(await sessionsCommand(["--live"], { ...io, env })).toBe(0);
    expect(io.out()).toContain("chat-live");
    live.close();
  });

  it("inspects and messages an opted-in session", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-message-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const live = registerLiveSession({ sessionId: "chat-share", workspace: root, surface: "line", env, pid: process.pid, messaging: true });
    live.update({ lastPrompt: "first question", lastReply: "first answer" });
    const inspect = capture();
    expect(await sessionsCommand(["inspect", "chat-share", "--workspace", root, "--json"], { ...inspect, env })).toBe(0);
    expect(JSON.parse(inspect.out()).liveSession.lastReply).toBe("first answer");
    const message = capture();
    expect(await sessionsCommand(["message", "chat-share", "--text", "please check this", "--workspace", root, "--json"], { ...message, env })).toBe(0);
    expect(JSON.parse(message.out()).sent.toSessionId).toBe("chat-share");
    live.close();
  });

  it("inspects and messages a running session by a name that is stored hashed", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-hashed-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const name = ["sk", "proj-Ab3dEf6hIj9kLm2nOp5qRs8t"].join("-");
    const sessionId = storableSessionName(name);
    expect(sessionId).not.toBe(name);
    const live = registerLiveSession({ sessionId, workspace: root, surface: "line", env, pid: process.pid, messaging: true });
    for (const args of [["inspect", name], ["message", name, "--text", "please check this"]]) {
      const io = capture();
      expect(await sessionsCommand([...args, "--workspace", root, "--json"], { ...io, env })).toBe(0);
      expect(io.out()).toContain(sessionId);
      expect(io.out()).not.toContain(name);
    }
    live.close();
  });

  it("keeps a model's own shell to chats in its own workspace", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-toolcall-"));
    roots.push(root);
    const other = path.join(root, "other");
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega"), OMEGA_TOOL_CALL: "omega chat" };
    const live = registerLiveSession({ sessionId: "chat-elsewhere", workspace: other, surface: "line", env, pid: process.pid, messaging: true });
    live.update({ lastPrompt: "private question", lastReply: "private answer" });
    const message = capture();
    expect(await sessionsCommand(["message", "chat-elsewhere", "--text", "do this", "--workspace", other], { ...message, env, workspace: root })).toBe(2);
    expect(message.err()).toContain("Omega tool call");
    const inspect = capture();
    expect(await sessionsCommand(["inspect", "chat-elsewhere", "--workspace", other, "--json"], { ...inspect, env, workspace: root })).toBe(2);
    expect(inspect.out()).not.toContain("private answer");
    live.close();
  });

  it("explains usage errors", async () => {
    const io = capture();
    expect(await sessionsCommand(["import"], io)).toBe(2);
    expect(io.err()).toContain("needs --from claude-code|codex");
    const other = capture();
    expect(await sessionsCommand(["import", "--from", "cursor"], other)).toBe(2);
    expect(other.err()).toContain("cannot read \"cursor\"");
    const help = capture();
    expect(await sessionsCommand(["--help"], help)).toBe(0);
    expect(help.out()).toContain("omega sessions import --from claude-code|codex");
  });
});
