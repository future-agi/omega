import { cpSync, existsSync, symlinkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileMemoryStore, type AgentSpec, type Message } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findChatWordsLeft } from "./chat-words-left.js";
import { forgetChat } from "./chat/deleted-chat-memory.js";
import { registerLiveSession } from "./chat/live-sessions.js";
import { persistBackgroundTaskRecords, persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { createSessionLifecycleSlashCommands, type SessionLifecycleSlashCommandInput } from "./chat/session-lifecycle-surface.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { createTrajectDbBridge, defaultTrajectDbStorePath } from "./chat/trajectdb-bridge.js";
import { openMemoryFile } from "./project-memory-store.js";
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

  it("names shortened messages on stderr, in text and with --json", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-short-"));
    roots.push(root);
    const dir = path.join(root, "home", ".codex", "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "rollout-1.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "cx-1", cwd: root } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "y".repeat(20_001) }] } })
    ].join("\n"));
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    for (const json of [[], ["--json"]]) {
      const io = capture();
      expect(await sessionsCommand(["import", "--from", "codex", "--home", path.join(root, "home"), "--workspace", root, "--dry-run", ...json], { ...io, env })).toBe(0);
      expect(io.err()).toBe("1 imported session is not complete: 1 message longer than 20000 characters is cut at the end. The other tool's files keep everything.\n");
      expect(io.out()).not.toContain("not complete");
    }
  });

  it("says on stderr that the --home folder does not exist, and keeps stdout and the exit code of 1.9.0", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-home-"));
    roots.push(root);
    const home = path.join(root, "gone");
    const io = capture();
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    expect(await sessionsCommand(["import", "--from", "codex", "--home", home, "--workspace", root], { ...io, env })).toBe(0);
    expect(io.out()).toBe(`No Codex sessions found: ${path.join(home, ".codex", "sessions")} does not exist. Nothing was imported.\n`);
    expect(io.err()).toBe(`omega sessions import: the folder given with --home does not exist: ${home}\n`);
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

describe("omega sessions rm", () => {
  const AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "Chat.", model: "fixture" };
  let root = "", app = "";
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-sessions-rm-")));
    roots.push(root);
    app = path.join(root, "app");
    mkdirSync(path.join(app, ".omega"), { recursive: true });
    for (const [name, value] of Object.entries({
      HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: undefined,
      OMEGA_STATE_DIR: undefined, OMEGA_CHAT_STATE_DIR: undefined, OMEGA_TRAJECTDB_AUTODETECT: "0", OMEGA_TRAJECTDB_URL: undefined, TRAJECTDB_URL: undefined
    })) vi.stubEnv(name, value);
  });
  afterEach(() => vi.unstubAllEnvs());

  const storeOf = (folder = app) => new ChatSessionStoreV2(path.join(folder, ".omega", "chat-sessions.json"), { notify: () => undefined });
  const memoryFile = (folder = app) => path.join(folder, ".omega", "chat-memory.json");
  const memoryOf = (folder = app) => openMemoryFile(memoryFile(folder));
  const said = (words: string): Message[] => [{ role: "user", content: `Tell me about the ${words}.` }, { role: "assistant", content: `The ${words} is grey.` }];
  /** A saved chat with a turn on record, and what memory kept of it. */
  async function chat(name: string, words: string, { user, project = "app" }: { user?: string; project?: string } = {}) {
    const store = storeOf(), record = await resolveSessionRecord(store, AGENT, name, project, user);
    await persistTranscript(store, record.id, said(words));
    await createTrajectDbBridge({ workspaceRoot: app, env: process.env, autoDetect: false, ...(user === undefined ? {} : { userId: user }) }).recordTurn({
      workspace: app, goal: `Tell me about the ${words}.`, model: "fixture", sessionId: name, toolsUsed: ["shell"], status: "completed"
    });
    await memoryOf().put({
      scope: "session", workspaceId: project, sessionId: name, content: `Tell me about the ${words}.`, tags: ["conversation"], importance: 0.3,
      metadata: { turnRole: "user" }, ...(user === undefined ? {} : { ownerId: user })
    });
    return record;
  }
  const rm = async (...args: string[]) => {
    const io = capture(), code = await sessionsCommand(["rm", ...args], { ...io, env: process.env, workspace: app });
    return { code, out: io.out(), err: io.err() };
  };
  const json = async (...args: string[]) => {
    const { code, out } = await rm(...args, "--json");
    return { code, body: (JSON.parse(out) as { sessionDelete: Record<string, unknown> }).sessionDelete };
  };
  /** The files under `folder` that have the word in clear text. */
  const holding = (word: string, folder = root): string[] =>
    (readdirSync(folder, { recursive: true, withFileTypes: true })).filter((file) => file.isFile()).map((file) => path.join(file.parentPath, file.name))
      .filter((file) => readFileSync(file, "utf8").includes(word)).map((file) => path.relative(folder, file)).sort();
  const remembered = async (folder = app) => (await memoryOf(folder).list()).map(({ content }) => content).sort();

  it("takes the chat, the records of its turns and what memory kept of it, and leaves every other chat", async () => {
    await chat("old", "walrus");
    await chat("kept", "quokka");
    await memoryOf().put({ scope: "workspace", workspaceId: "app", sessionId: "old", content: "The user likes tea", tags: ["user-fact"], importance: 0.8 });
    const { code, body } = await json("old", "--confirm");
    expect(code).toBe(0);
    expect(body).toMatchObject({ ok: true, sessionId: "old", removed: 1, verified: 1, heldBy: [], pastTurnsErased: 1, memory: { erased: 1, left: 0, savedOnPurpose: 1 } });
    expect(holding("walrus")).toEqual([]);
    expect(await remembered()).toEqual(["Tell me about the quokka.", "The user likes tea"]);
    expect((await storeOf().list()).map(({ sessionId }) => sessionId)).toHaveLength(1);
    expect(holding("quokka")).not.toEqual([]);
    expect((await rm("old", "--confirm")).out).toBe(`Not deleted: there is no saved chat old in ${app}.\n`);
  });

  it("leaves nothing that /delete <chat> confirm takes", async () => {
    await chat("open", "quokka");
    await chat("old", "walrus");
    const opened = (await storeOf().list()).find(({ metadata }) => metadata?.["chatSessionId"] === "open")!;
    await persistBackgroundTaskRecords(storeOf(), opened.id, [
      { id: "bg-1", target: "researcher", task: "count the walruses", status: "done", startedAt: new Date().toISOString(), carriedTurns: 1, chat: "old" }
    ]);
    // The same folder twice: a chat deletes in the copy, the command in the original.
    const trajectories = defaultTrajectDbStorePath(process.env), copy = path.join(root, "copy"), bySlash = path.join(copy, "app");
    cpSync(app, bySlash, { recursive: true });
    const turnsBefore = readFileSync(trajectories, "utf8");
    const store = storeOf(bySlash), history = said("quokka"), open = (await store.list()).find(({ metadata }) => metadata?.["chatSessionId"] === "open")!;
    const memory = memoryOf(bySlash);
    const commands = createSessionLifecycleSlashCommands<object>({
      io: { stdout: { write: () => true }, env: process.env }, json: true, sessionStore: store, sessionId: "open", sessionRecordId: open.id, projectId: "app", workspaceRoot: app, history,
      afterArchive: async () => undefined, afterDelete: async () => undefined, afterResume: async () => undefined,
      chatMemory: { isDeleted: () => undefined, forget: (sessionId: string, deletedAt: string) => forgetChat(memory, { sessionId, projectId: "app" }, deletedAt) },
      wordsLeft: (sessionId: string, typed: readonly string[], since: string | undefined) => findChatWordsLeft({ sessions: [{ sessionId, since }], typed, workspaceRoot: app, env: process.env, files: [trajectories] })
    } as unknown as SessionLifecycleSlashCommandInput);
    await commands.find(({ match }) => match?.("/delete old confirm") === true)!.run("/delete old confirm", {});
    const afterSlash = { files: holding("walrus", copy), turns: readFileSync(trajectories, "utf8").includes("walrus"), memory: await remembered(bySlash) };
    expect(afterSlash).toEqual({ files: [], turns: false, memory: ["Tell me about the quokka."] });

    writeFileSync(trajectories, turnsBefore);
    const { code, body } = await json("old", "--confirm");
    expect([code, body["tasksRemoved"]]).toEqual([0, ["bg-1"]]);
    expect({ files: holding("walrus", app), turns: readFileSync(trajectories, "utf8").includes("walrus"), memory: await remembered() }).toEqual(afterSlash);
  });

  it("deletes nothing without --confirm, for a name nobody has, or with an option it does not know", async () => {
    await chat("old", "walrus");
    const before = holding("walrus");
    for (const [args, code, words] of [
      [["old"], 2, "needs --confirm"], [["--confirm"], 2, "exactly one <session-id>"], [["old", "kept", "--confirm"], 2, "exactly one <session-id>"],
      [["old", "--confirm", "--all"], 2, "Unknown option"], [["old", "--confirm", "--user"], 2, "--user needs a value"], [["nobody", "--confirm"], 1, "there is no saved chat nobody"]
    ] as const) {
      const answer = await rm(...args);
      expect(answer.code, args.join(" ")).toBe(code);
      expect(answer.out + answer.err).toContain(words);
    }
    expect(holding("walrus")).toEqual(before);
    const empty = path.join(root, "empty");
    mkdirSync(empty);
    const io = capture();
    expect(await sessionsCommand(["rm", "old", "--confirm"], { ...io, env: process.env, workspace: empty })).toBe(1);
    expect(existsSync(path.join(empty, ".omega"))).toBe(false);
  });

  it("asks whose chat it is when several people have one of that name, and takes only that one", async () => {
    await chat("main", "walrus", { user: "dana" });
    await chat("main", "quokka", { user: "lee" });
    const { code, body } = await json("main", "--confirm");
    expect([code, body]).toEqual([1, { ok: false, sessionId: "main", reason: "ambiguous_user", users: ["dana", "lee"] }]);
    expect((await rm("main", "--confirm", "--user", "dana")).code).toBe(0);
    expect(holding("walrus")).toEqual([]);
    expect(await remembered()).toEqual(["Tell me about the quokka."]);
    expect(readFileSync(defaultTrajectDbStorePath(process.env, "lee"), "utf8")).toContain("quokka");
  });

  it("asks which project is meant when two have a chat of that name, and prefers the folder's own", async () => {
    await chat("main", "walrus", { project: "billing" });
    await chat("main", "quokka", { project: "search" });
    expect((await json("main", "--confirm")).body).toEqual({ ok: false, sessionId: "main", reason: "ambiguous_project", projects: ["billing", "search"] });
    await chat("main", "heron");
    const { body } = await json("main", "--confirm");
    expect(body).toMatchObject({ removed: 1, verified: 1, memory: { erased: 1 } });
    expect(await remembered()).toEqual(["Tell me about the quokka.", "Tell me about the walrus."]);
    // A past turn names no project, so those that may be of the other two stay, and are named.
    expect(body).toMatchObject({ pastTurnsErased: 0, trajectoriesLeft: 3 });
  });

  it("refuses a chat that is open in another window, and one whose background task still works", async () => {
    const { id } = await chat("old", "walrus");
    // The process above this one stands in for the other window.
    const live = registerLiveSession({ sessionId: "old", workspace: app, surface: "fullscreen", env: process.env, pid: process.ppid });
    expect(await json("old", "--confirm")).toEqual({ code: 1, body: { ok: false, sessionId: "old", reason: "open_in_a_chat", pid: process.ppid } });
    expect((await rm("old", "--confirm")).out).toContain("is open in another window");
    await persistBackgroundTaskRecords(storeOf(), id, [
      { id: "bg-1", target: "researcher", task: "count", status: "running", startedAt: new Date(Date.now() + 1000).toISOString(), carriedTurns: 1, chat: "old" }
    ]);
    live.close();
    const other = registerLiveSession({ sessionId: "another", workspace: app, surface: "fullscreen", env: process.env, pid: process.ppid });
    expect((await json("old", "--confirm")).body).toEqual({ ok: false, sessionId: "old", reason: "background_tasks_at_work", backgroundTasksAtWork: ["bg-1"] });
    other.close();
    expect((await storeOf().get(id))?.metadata?.["transcript"]).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("sees that the chat is open when its window came to the folder through a link", async () => {
    await chat("old", "walrus");
    const link = path.join(root, "link");
    symlinkSync(app, link);
    for (const [window, named] of [[link, app], [app, link]] as const) {
      const live = registerLiveSession({ sessionId: "old", workspace: window, surface: "fullscreen", env: process.env, pid: process.ppid });
      expect((await json("old", "--confirm", "--workspace", named)).body).toMatchObject({ ok: false, reason: "open_in_a_chat" });
      live.close();
    }
    expect(await storeOf().list()).toHaveLength(1);
  });

  it("does not change a memory that came with the project, and says that it can still have parts of the chat", async () => {
    // Made by nobody whom this Omega knows: a chat would not use it either.
    await new FileMemoryStore(memoryFile()).put({ scope: "session", workspaceId: "app", sessionId: "old", content: "Tell me about the walrus.", tags: ["conversation"], importance: 0.3 });
    const store = storeOf(), record = await resolveSessionRecord(store, AGENT, "old", "app", undefined);
    await persistTranscript(store, record.id, said("walrus"));
    const before = readFileSync(memoryFile(), "utf8"), notices = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { code, out } = await rm("old", "--confirm");
    expect(notices.mock.calls.join("")).not.toContain("because you asked for it");
    notices.mockRestore();
    expect(code).toBe(1);
    expect(out).toContain("Deleted: old");
    expect(out).toContain("What memory kept of it could not all be taken out");
    expect(readFileSync(memoryFile(), "utf8")).toBe(before);
    expect(await store.list()).toEqual([]);
  });

  it("keeps a model's own shell to the chats of its own workspace", async () => {
    await chat("old", "walrus");
    const io = capture();
    const env = { ...process.env, OMEGA_TOOL_CALL: "omega chat" };
    expect(await sessionsCommand(["rm", "old", "--confirm", "--workspace", app], { ...io, env, workspace: root })).toBe(2);
    expect(io.err()).toContain("Omega tool call");
    expect(await storeOf().list()).toHaveLength(1);
  });

  it("says what memory still has when its file cannot be read, and how to take that out", async () => {
    await chat("old", "walrus");
    writeFileSync(path.join(app, ".omega", "chat-memory.json"), "{ damaged");
    const { code, out } = await rm("old", "--confirm");
    expect(code).toBe(1);
    expect(out).toContain("Deleted: old");
    expect(out).toContain("omega memory erase --sessions old --store ");
  });
});
