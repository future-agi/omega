import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionsCommand } from "../sessions-command.js";
import { LIVE_SESSION_PROTOCOL, anotherChatNotice, formatLiveSessions, listLiveSessions, liveSessionsDir, registerLiveSession, sendLiveSessionMessage } from "./live-sessions.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-live-sessions-"));
  roots.push(root);
  return { HOME: root, OMEGA_HOME: path.join(root, "omega") };
}

describe("live sessions registry", () => {
  it("lists running chats with state, cost and pending approvals, and forgets one when it closes", () => {
    const e = env();
    const first = registerLiveSession({ sessionId: "chat-a", workspace: "/work/a", surface: "fullscreen", env: e, pid: process.pid });
    first.update({ state: "working", costUsd: 0.0123, costPriced: true });
    first.approval(1);
    const listed = listLiveSessions({ env: e });
    expect(listed).toEqual([expect.objectContaining({
      pid: process.pid, sessionId: "chat-a", workspace: path.resolve("/work/a"), surface: "fullscreen",
      state: "waiting-approval", costUsd: 0.0123, costPriced: true, pendingApprovals: 1
    })]);
    const table = formatLiveSessions(listed, { currentPid: process.pid });
    expect(table).toContain("waiting-approval");
    expect(table).toContain("$0.0123");
    expect(table).toContain("1 waiting");
    expect(table).toContain("* this chat");
    first.approval(-1);
    first.update({ state: "idle" });
    expect(listLiveSessions({ env: e })[0]).toMatchObject({ state: "idle", pendingApprovals: 0 });
    first.close();
    expect(existsSync(first.file)).toBe(false);
    expect(listLiveSessions({ env: e })).toEqual([]);
    expect(formatLiveSessions([])).toBe("No Omega chat sessions are running on this machine.\n");
  });

  it("delivers opted-in messages and bounds recent prompt/reply text", async () => {
    const e = env();
    const receiver = registerLiveSession({ sessionId: "receiver", workspace: "/work/shared", surface: "line", env: e, pid: process.pid, messaging: true });
    const seen: string[] = [];
    receiver.onMessage((message) => seen.push(message.text));
    const sender = registerLiveSession({ sessionId: "sender", workspace: "/work/shared", surface: "line", env: e, pid: 4242 });
    const target = listLiveSessions({ env: e, isAlive: (pid) => pid === process.pid || pid === 4242 }).find((entry) => entry.sessionId === "receiver")!;
    sendLiveSessionMessage({ target, workspace: "/work/shared", text: "hello", fromSessionId: "sender", env: e });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen).toEqual(["hello"]);
    receiver.update({ lastPrompt: "x".repeat(9_000), lastReply: "y".repeat(9_000) });
    expect(listLiveSessions({ env: e })[0]).toMatchObject({ lastPrompt: expect.stringContaining("[truncated]"), lastReply: expect.stringContaining("[truncated]") });
    sender.close();
    receiver.close();
  });

  it("keeps prompt and reply text only for an opted-in chat, masked, and out of the --live listing", async () => {
    const e = { ...env(), ANTHROPIC_API_KEY: "sk-ant-live-session-held-value" };
    const quiet = registerLiveSession({ sessionId: "quiet", workspace: "/work/q", surface: "line", env: e, pid: process.pid });
    quiet.update({ lastPrompt: "private prompt text", lastReply: "private reply text" });
    expect(readFileSync(quiet.file, "utf8")).not.toContain("private");
    quiet.close();

    const open = registerLiveSession({ sessionId: "open", workspace: "/work/q", surface: "line", env: e, pid: process.pid, messaging: true });
    open.update({ lastPrompt: "use sk-ant-live-session-held-value here", lastReply: "shared reply text" });
    expect(listLiveSessions({ env: e })[0]?.lastPrompt).not.toContain("sk-ant-live-session-held-value");
    expect(listLiveSessions({ env: e })[0]?.lastReply).toBe("shared reply text");
    let out = "";
    expect(await sessionsCommand(["--live", "--json"], { env: e, stdout: { write: (text: string) => { out += text; return true; } } })).toBe(0);
    expect(out).toContain("\"open\"");
    expect(out).not.toContain("shared reply text");
    open.close();
  });

  it("gives the chat no message where it takes none, and tells the sender why", async () => {
    const e = env();
    const seen: string[] = [];
    let refusal: string | null | undefined = null;
    const receiver = registerLiveSession({ sessionId: "receiver", workspace: "/work/shared", surface: "line", env: e, messaging: true, messageRefusal: () => refusal });
    receiver.onMessage((message) => seen.push(message.text));
    const inbox = path.join(e.OMEGA_HOME!, "live-session-messages", String(process.pid));
    const before = listLiveSessions({ env: e })[0]!;
    sendLiveSessionMessage({ target: before, workspace: "/work/shared", text: "early", env: e });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(readdirSync(inbox)).toHaveLength(1); // not known yet: it waits
    refusal = "start the chat in a project folder";
    await vi.waitFor(() => expect(listLiveSessions({ env: e })[0]?.messagingRefused).toBe(refusal), { timeout: 5_000 });
    const target = listLiveSessions({ env: e })[0]!;
    expect(() => sendLiveSessionMessage({ target, workspace: "/work/shared", text: "late", env: e })).toThrow("takes no messages: start the chat in a project folder.");
    // A command in such a chat can put a link in place of the inbox. The chat must not work in the folder it leads to.
    const other = path.join(e.HOME!, "other");
    mkdirSync(other);
    writeFileSync(path.join(other, "settings.json"), "{}");
    rmSync(inbox, { recursive: true });
    symlinkSync(other, inbox);
    sendLiveSessionMessage({ target: before, workspace: "/work/shared", text: "forced", env: e });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(readdirSync(other)).toHaveLength(2);
    expect(seen).toEqual([]);
    receiver.close();
    expect(readdirSync(other)).toHaveLength(2);
  });

  it("does not follow a link in place of the inbox", async () => {
    const e = env();
    const seen: string[] = [];
    const other = path.join(e.HOME!, "other");
    mkdirSync(other);
    writeFileSync(path.join(other, "settings.json"), "{}");
    mkdirSync(path.join(e.OMEGA_HOME!, "live-session-messages"), { recursive: true });
    symlinkSync(other, path.join(e.OMEGA_HOME!, "live-session-messages", String(process.pid)));
    const receiver = registerLiveSession({ sessionId: "receiver", workspace: "/work/shared", surface: "line", env: e, messaging: true });
    receiver.onMessage((message) => seen.push(message.text));
    sendLiveSessionMessage({ target: listLiveSessions({ env: e })[0]!, workspace: "/work/shared", text: "through the link", env: e });
    await new Promise((resolve) => setTimeout(resolve, 600));
    receiver.close();
    expect(readdirSync(other)).toHaveLength(2);
    expect(seen).toEqual([]);
  });

  it("deletes nothing when it closes, where it took no message", async () => {
    const e = env();
    const receiver = registerLiveSession({ sessionId: "receiver", workspace: "/work/shared", surface: "line", env: e, messaging: true, messageRefusal: () => "start the chat in a project folder" });
    await vi.waitFor(() => expect(listLiveSessions({ env: e })[0]?.messagingRefused).toBeDefined(), { timeout: 5_000 });
    // A command in such a chat can put a link in place of the folder that holds the inboxes.
    const other = path.join(e.HOME!, "other");
    mkdirSync(path.join(other, String(process.pid)), { recursive: true });
    writeFileSync(path.join(other, String(process.pid), "kept.json"), "{}");
    symlinkSync(other, path.join(e.OMEGA_HOME!, "live-session-messages"));
    receiver.close();
    expect(readdirSync(path.join(other, String(process.pid)))).toEqual(["kept.json"]);
  });

  it("delivers a message that came before the chat knew that it takes messages", async () => {
    const e = env();
    const seen: string[] = [];
    let refusal: null | undefined = null;
    const receiver = registerLiveSession({ sessionId: "receiver", workspace: "/work/shared", surface: "line", env: e, messaging: true, messageRefusal: () => refusal });
    receiver.onMessage((message) => seen.push(message.text));
    sendLiveSessionMessage({ target: listLiveSessions({ env: e })[0]!, workspace: "/work/shared", text: "early", env: e });
    refusal = undefined;
    await vi.waitFor(() => expect(seen).toEqual(["early"]), { timeout: 5_000 });
    receiver.close();
  });

  it("rejects messages to a chat that did not opt in or lives in another workspace", () => {
    const e = env();
    const receiver = registerLiveSession({ sessionId: "receiver", workspace: "/work/shared", surface: "line", env: e, pid: process.pid });
    const target = listLiveSessions({ env: e })[0]!;
    expect(() => sendLiveSessionMessage({ target, workspace: "/work/shared", text: "nope", env: e })).toThrow(/opted in/);
    receiver.close();
  });

  it("drops and deletes an entry whose process is gone (a crashed chat)", () => {
    const e = env();
    const dir = liveSessionsDir(e);
    mkdirSync(dir, { recursive: true });
    const deadPid = 999_999_9;
    const stale = path.join(dir, `${deadPid}.json`);
    writeFileSync(stale, JSON.stringify({ protocol: LIVE_SESSION_PROTOCOL, pid: deadPid, sessionId: "gone", workspace: "/w", surface: "line", startedAt: "2026-12-14T00:00:00.000Z", updatedAt: "", state: "idle", costUsd: 0, costPriced: false, pendingApprovals: 0 }));
    writeFileSync(path.join(dir, "12.json"), "{broken");
    const alive = registerLiveSession({ sessionId: "chat-live", workspace: "/w2", surface: "line", env: e, pid: 4242 });
    const listed = listLiveSessions({ env: e, isAlive: (pid) => pid === 4242 });
    expect(listed.map((entry) => entry.sessionId)).toEqual(["chat-live"]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(path.join(dir, "12.json"))).toBe(false);
    alive.close();
  });

  it("keeps an entry it cannot read while the process its file name names runs, and tells of it", () => {
    const e = env();
    const dir = liveSessionsDir(e);
    mkdirSync(dir, { recursive: true });
    const entryOf = (pid: number) => JSON.stringify({ protocol: LIVE_SESSION_PROTOCOL, pid, sessionId: "s1", workspace: "/w" });
    const broken = path.join(dir, "4242.json");
    const ofAnother = path.join(dir, "4243.json");
    writeFileSync(broken, "{broken");
    writeFileSync(ofAnother, entryOf(999_999_9));
    const list = (...running: readonly number[]) => {
      const unread: string[] = [];
      const listed = listLiveSessions({ env: e, isAlive: (pid) => running.includes(pid), onUnread: (file, code) => void unread.push(`${path.basename(file)} ${code}`) });
      return [listed, unread.sort(), [broken, ofAnother].map((file) => existsSync(file))];
    };
    expect(list(4242, 4243)).toEqual([[], ["4242.json INVALID", "4243.json INVALID"], [true, true]]);
    expect(list(4242, 4243)).toEqual([[], ["4242.json INVALID", "4243.json INVALID"], [true, true]]);
    expect(list(4243)).toEqual([[], ["4243.json INVALID"], [false, true]]);
    expect(list()).toEqual([[], [], [false, false]]);
  });
});

describe("the notice that another chat can change the same files", () => {
  const COPY = " To give a chat its own copy, start it with omega chat --worktree <name>.";
  const HERE = "Another chat is open in this folder. Both can change the same files.";
  const ABOVE = "Another chat is open in a folder above this one. Both can change the same files.";
  const running = { isAlive: () => true, processStartedAt: () => undefined };

  /** A project folder, with a `.git` unless told otherwise, and a chat of another process in each of `chats`. */
  function project(chats: readonly string[], git = true): { readonly e: NodeJS.ProcessEnv; readonly folder: string } {
    const e = env();
    const folder = path.join(e.HOME!, "project");
    mkdirSync(path.join(folder, "sub"), { recursive: true });
    mkdirSync(path.join(folder, "other"));
    if (git) mkdirSync(path.join(folder, ".git"));
    chats.forEach((chat, index) => registerLiveSession({ sessionId: `other-${index}`, workspace: path.join(folder, chat), surface: "line", env: e, pid: process.pid + 10_000 + index }));
    return { e, folder };
  }

  it("speaks for a chat in this folder, in one inside it and in one that holds it, and for no other", () => {
    const same = project([""]);
    expect(anotherChatNotice(same.folder, { env: same.e, ...running })).toBe(HERE + COPY);
    expect(anotherChatNotice(path.join(same.folder, "sub"), { env: same.e, ...running })).toBe(ABOVE + COPY);
    const inside = project(["sub"]);
    expect(anotherChatNotice(inside.folder, { env: inside.e, ...running })).toBe(HERE + COPY);
    expect(anotherChatNotice(path.join(inside.folder, "other"), { env: inside.e, ...running })).toBeUndefined();
    expect(anotherChatNotice(path.dirname(inside.folder), { env: env(), ...running })).toBeUndefined();
    // Another Omega home does not know this one's chats.
    expect(anotherChatNotice(same.folder, { env: env(), ...running })).toBeUndefined();
  });

  it("does not count this chat itself, and finds the other one through a linked path", () => {
    const { e, folder } = project([""]);
    const own = registerLiveSession({ sessionId: "own", workspace: path.join(folder, "other"), surface: "line", env: e, pid: process.pid });
    expect(anotherChatNotice(path.join(folder, "other"), { env: { ...e }, ...running })).toBe(ABOVE + COPY);
    own.close();
    const link = path.join(e.HOME!, "link");
    symlinkSync(folder, link);
    expect(anotherChatNotice(link, { env: e, ...running })).toBe(HERE + COPY);
    const alone = project([]);
    registerLiveSession({ sessionId: "own", workspace: alone.folder, surface: "line", env: alone.e, pid: process.pid });
    expect(anotherChatNotice(alone.folder, { env: alone.e, ...running })).toBeUndefined();
  });

  it("leaves a window with this same session to the session's own note, and still names another chat", () => {
    const same = project([""]);
    expect(anotherChatNotice(same.folder, { env: same.e, ownSession: "other-0", ...running })).toBeUndefined();
    const two = project(["", ""]);
    expect(anotherChatNotice(two.folder, { env: two.e, ownSession: "other-0", ...running })).toBe(HERE + COPY);
  });
  it("takes a worktree for a folder of its own, and speaks for a second chat in the same worktree", () => {
    const tree = path.join(".omega", "worktrees", "lane");
    const { e, folder } = project([]);
    mkdirSync(path.join(folder, tree), { recursive: true });
    writeFileSync(path.join(folder, tree, ".git"), "gitdir: elsewhere\n");
    registerLiveSession({ sessionId: "in-tree", workspace: path.join(folder, tree), surface: "line", env: e, pid: process.pid + 10_000 });
    expect(anotherChatNotice(folder, { env: e, ...running })).toBeUndefined();
    expect(anotherChatNotice(path.join(folder, tree), { env: e, ...running })).toBe(HERE + COPY);
  });

  it("names no worktree where there is no git project to make one of", () => {
    const { e, folder } = project([""], false);
    expect(anotherChatNotice(folder, { env: e, ...running })).toBe(HERE);
  });

  it("says nothing for a chat whose process is gone, or whose pid another program has now", () => {
    const { e, folder } = project([""]);
    const entry = listLiveSessions({ env: e, isAlive: () => true })[0]!;
    const registered = Date.parse(entry.startedAt);
    const at = (started: number | undefined) => anotherChatNotice(folder, { env: e, isAlive: () => true, processStartedAt: () => started });
    expect(at(registered - 3_000)).toBe(HERE + COPY);
    expect(at(registered + 60_000)).toBeUndefined();
    expect(at(Infinity)).toBeUndefined(); // it has exited and nobody has collected it yet
    expect(anotherChatNotice(folder, { env: e, isAlive: () => false })).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("reads when a real process started", () => {
    const { e, folder } = project([]);
    // This test's own process, under another chat's name: started before it registered, or long after.
    const registerAt = (now: Date) => registerLiveSession({ sessionId: "real", workspace: folder, surface: "line", env: e, pid: process.pid, now: () => now });
    registerAt(new Date());
    expect(anotherChatNotice(folder, { env: e, pid: -1 })).toBe(HERE + COPY);
    registerAt(new Date(Date.now() - 30 * 24 * 3_600_000));
    expect(anotherChatNotice(folder, { env: e, pid: -1 })).toBeUndefined();
  });
});
