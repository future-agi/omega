import { goesOnHere } from "./chat-to-copy.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { AgentSpec, DurableRunRecord, Message, ModelProvider } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { saveFailureReason, saveFailureRepair } from "./save-failure.js";
import {
  adoptSavedTranscript,
  freeBackgroundTaskNumber,
  knownBackgroundTasks,
  noteDeletedMessages,
  persistBackgroundTaskRecords,
  persistTranscript,
  persistTuiTurnQueue,
  persistWorkflowReceipt,
  resolveSessionRecord,
  restoreBackgroundTaskRecords,
  restoreTranscript,
  restoreTuiTurnQueue,
  turnsRemovedNote,
} from "./session-controls.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import {
  copyOfUnsavedChat,
  freeCopyIn,
  hasNoRecord,
  notSavedExitLine,
  notSavedLine,
  sessionLineOnExit,
  takeChatSaveNews,
} from "./session-saves.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { bindLiveChatSession, liveChatSessionRef } from "./session-switch.js";
import {
  createTuiExitText,
  registerTuiExitEpilogue,
  SAVE_DID_NOT_FINISH,
} from "./tui/exit-epilogue.js";
import { createLiveTuiController } from "./tui/live-controller.js";

/** A chat that cannot be saved says so at once, with the reason and a way out, and never ends with "session saved". */

const AGENT = {
  id: "a",
  name: "A",
  instructions: "x",
  model: "echo",
  tools: [],
} as unknown as AgentSpec;
const PERSON = { person: true };
const RESUME = "resume: omega chat --continue (or --session s)";
const GOES_ON = goesOnHere("s");
let top: string;
let project: string;
let file: string;

beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-session-saves-"));
  project = path.join(top, "project");
  file = path.join(project, ".omega", "chat-sessions.json");
  mkdirSync(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(top, { recursive: true, force: true });
});

const error = (code: string, at?: string): Error =>
  Object.assign(new Error(`${code}: injected`), {
    code,
    ...(at !== undefined ? { path: at } : {}),
  });
const history = (...texts: string[]): Message[] =>
  texts.flatMap((content) => [
    { role: "user", content } as Message,
    { role: "assistant", content: `re ${content}` } as Message,
  ]);

async function open(): Promise<{ store: ChatSessionStoreV2; record: DurableRunRecord }> {
  const store = new ChatSessionStoreV2(file);
  const record = await resolveSessionRecord(store, AGENT, "s", "p");
  bindLiveChatSession(store, { sessionId: "s", recordId: record.id });
  return { store, record };
}
/** The user messages of session `s` as a new process reads them. */
async function onDisk(): Promise<string[]> {
  const records = await new ChatSessionStoreV2(file).list();
  return records.flatMap((record) =>
    restoreTranscript(record).flatMap(({ role, content }) =>
      role === "user" ? [String(content)] : [],
    ),
  );
}

describe("a save that fails while the chat runs", () => {
  it("is said once with the reason and a way out, and the next save that works says that too", async () => {
    const { store, record } = await open();
    await persistTranscript(store, record.id, history("one"));
    expect(takeChatSaveNews(record.id, PERSON)).toBeUndefined();

    const update = vi.spyOn(store, "updateFrom").mockRejectedValue(error("ENOSPC"));
    await persistTranscript(store, record.id, history("one", "two"));
    const said = takeChatSaveNews(record.id, PERSON);
    expect(said).toContain(
      `no space left on the disk (ENOSPC) at ${path.join(project, ".omega", "chat-sessions.v2")}`,
    );
    expect(said).toContain("You can go on: each answer tries again to save all of it.");
    expect(said).toContain("Make room on that disk, or keep a copy elsewhere with /export <file>");
    await persistTranscript(store, record.id, history("one", "two", "three"));
    expect(takeChatSaveNews(record.id, PERSON)).toBeUndefined();
    expect(notSavedExitLine(record.id, RESUME)).toBe(
      `session saved without your last 2 messages (no space left on the disk (ENOSPC) at ${path.join(project, ".omega", "chat-sessions.v2")}) — ${RESUME}\n`,
    );

    update.mockRestore();
    await persistTranscript(store, record.id, history("one", "two", "three", "four"));
    expect(takeChatSaveNews(record.id, PERSON)).toBe(
      "This chat is saved again, with everything in it.",
    );
    expect(notSavedExitLine(record.id, RESUME)).toBeUndefined();
    expect(sessionLineOnExit({ recordId: record.id, sessionId: "s" }, true)).toBe(
      `Saved. ${GOES_ON}\n`,
    );
    expect(await onDisk()).toEqual(["one", "two", "three", "four"]);
  });

  it.each([
    ["ENOSPC", "the disk is full"],
    ["EDQUOT", "your share of the disk is used up"],
    ["EACCES", "Omega may not write into its folder here"],
    ["EROFS", "nothing can be written on this disk"],
    ["ENFILE", "writing it failed"],
  ])(
    "the full screen says %s in one short sentence, without a code or a path",
    async (code, words) => {
      const { store, record } = await open();
      await persistTranscript(store, record.id, history("one"));
      vi.spyOn(store, "updateFrom").mockRejectedValue(
        error(code, path.join(project, ".omega", "chat-sessions.v2", "a.json")),
      );
      await persistTranscript(store, record.id, history("one", "two"));
      const said = takeChatSaveNews(record.id, { person: true, hasList: true });
      expect(said).toBe(`This chat cannot be saved: ${words}. You can go on.`);
      // The last line at the end keeps the code and the place.
      expect(notSavedExitLine(record.id, RESUME)).toContain(`(${code}) at ${project}`);
      expect(copyOfUnsavedChat(record.id)).toBeDefined();
    },
  );

  it("another reason is said as well, and a script gets the flag instead of a command", async () => {
    const { store, record } = await open();
    const update = vi.spyOn(store, "updateFrom").mockRejectedValue(error("ENOSPC"));
    await persistTranscript(store, record.id, history("one"));
    expect(takeChatSaveNews(record.id, { person: false })).toMatch(
      /^This chat cannot be saved: no space left .*\. Make room on that disk, or name a file in another folder with --session-store\.$/u,
    );
    update.mockRejectedValue(
      error("EROFS", path.join(project, ".omega", "chat-sessions.v2", "index.json.lock")),
    );
    await persistTranscript(store, record.id, history("one"));
    const said = takeChatSaveNews(record.id, { person: false });
    expect(said).toContain(
      `read-only file system (EROFS) at ${path.join(project, ".omega", "chat-sessions.v2")}. Name a file`,
    );
  });

  it("the folder of the chats was removed: it is made again with everything in it, in one record", async () => {
    const { store, record } = await open();
    await persistTranscript(store, record.id, history("one"));
    rmSync(path.join(project, ".omega"), { recursive: true });
    await persistTranscript(store, record.id, history("one", "two"));
    expect(takeChatSaveNews(record.id, PERSON)).toContain(
      "It is there again, and this chat is saved in it",
    );
    expect(await onDisk()).toEqual(["one", "two"]);
    await persistTranscript(store, record.id, history("one", "two", "three")); // the id of before still leads to it
    expect(await onDisk()).toEqual(["one", "two", "three"]);
    expect(liveChatSessionRef(store)?.sessionId).toBe("s");
    expect(notSavedExitLine(record.id, RESUME)).toBeUndefined();
  });

  it("a chat that was made again goes on being the chat of two windows", async () => {
    const { store, record } = await open();
    await persistTranscript(store, record.id, history("one"));
    rmSync(path.join(project, ".omega"), { recursive: true });
    await persistTranscript(store, record.id, history("one", "two"));
    // A second window opens what is there now and says something.
    const other = new ChatSessionStoreV2(file);
    const [there] = await other.list();
    adoptSavedTranscript(other, there!);
    await persistTranscript(other, there!.id, [...restoreTranscript(there!), ...history("three")]);
    await persistTranscript(store, record.id, history("one", "two", "four"));
    expect([...(await onDisk())].sort()).toEqual(["four", "one", "three", "two"]);
    expect(turnsRemovedNote((await other.list())[0]!)).toBeUndefined();
  });

  it("what this window deleted does not come back with the folder", async () => {
    const { store, record } = await open();
    const before = history("a secret");
    await persistTranscript(store, record.id, before);
    noteDeletedMessages(before);
    await persistTranscript(store, record.id, [], undefined, {
      replace: true,
      deletedAt: "2026-12-26T00:00:00.000Z",
    });
    rmSync(path.join(project, ".omega"), { recursive: true });
    await persistTranscript(store, record.id, [...before, ...history("new")]);
    expect(await onDisk()).toEqual(["new"]);
    rmSync(path.join(project, ".omega"), { recursive: true });
    await persistTranscript(store, record.id, [], undefined, { replace: true });
    expect(existsSync(path.join(project, ".omega", "chat-sessions.v2", "records"))).toBe(false);
  });

  it("counts what is missing by this window's own messages, not by another window's", async () => {
    const { store, record } = await open();
    await persistTranscript(store, record.id, history("one"));
    const other = new ChatSessionStoreV2(file);
    const [there] = await other.list();
    adoptSavedTranscript(other, there!);
    await persistTranscript(other, there!.id, [...restoreTranscript(there!), ...history("x", "y")]);
    await persistTranscript(store, record.id, history("one", "two"));
    vi.spyOn(store, "updateFrom").mockRejectedValue(error("ENOSPC"));
    await persistTranscript(store, record.id, history("one", "two", "three"));
    expect(notSavedExitLine(record.id, RESUME)).toContain(
      "session saved without your last message (",
    );
    expect(notSavedLine(record.id, GOES_ON)).toMatch(
      /^Saved without your last message: .*\. To go on with this chat: omega -c/u,
    );
  });

  it("the project itself is gone: nothing is made in its place", async () => {
    const { store, record } = await open();
    await persistTranscript(store, record.id, history("one"));
    rmSync(project, { recursive: true });
    expect((await persistTranscript(store, record.id, history("one", "two"))).saved).toBe(false);
    expect(existsSync(project)).toBe(false);
    expect(takeChatSaveNews(record.id, PERSON)).toContain(
      "chat-sessions.v2 is gone. You can go on",
    );
    expect(notSavedExitLine(record.id, RESUME)).toMatch(
      /^session not saved — .* is gone, so there is nothing to resume\n$/u,
    );
    expect(notSavedLine(record.id, GOES_ON)).toMatch(/^Not saved: .* is gone\.\n$/u);
  });

  it("a chat that was deleted or erased elsewhere stays away", async () => {
    const { store, record } = await open();
    await persistTranscript(store, record.id, history("one"));
    const records = path.join(project, ".omega", "chat-sessions.v2", "records");
    rmSync(path.join(records, readdirSync(records)[0]!));
    await persistTranscript(store, record.id, history("one", "two"));
    expect(readdirSync(records)).toEqual([]);
    expect(takeChatSaveNews(record.id, PERSON)).toBe(
      "This chat cannot be saved: its saved record was deleted. You can go on; /fork <name> goes on in a new saved chat with everything in it.",
    );
    expect(notSavedExitLine(record.id, RESUME)).toContain(
      "session not saved — its saved record was deleted",
    );
    rmSync(path.join(project, ".omega"), { recursive: true }); // somebody who wants all of it gone
    await persistTranscript(store, record.id, history("one", "two", "three"));
    expect(await onDisk()).toEqual([]);
  });
});

it("a chat that could not be saved at its start is saved as soon as that works", async () => {
  writeFileSync(path.join(project, ".omega"), "a file in the way");
  const { store, record } = await open();
  expect(hasNoRecord(record.id)).toBe(true);
  expect(takeChatSaveNews(record.id, PERSON)).toContain(
    "This chat cannot be saved: a file is in the way of the folder",
  );
  await persistTranscript(store, record.id, history("one"));
  expect(notSavedExitLine(record.id, RESUME)).toContain("so there is nothing to resume");
  rmSync(path.join(project, ".omega"));
  await persistTranscript(store, record.id, history("one", "two"));
  expect(takeChatSaveNews(record.id, PERSON)).toBe(
    "This chat is saved again, with everything in it.",
  );
  expect(hasNoRecord(record.id)).toBe(false);
  expect(await onDisk()).toEqual(["one", "two"]);
});

describe("what stands in a record beside the messages", () => {
  const task = (id: string, status: "running" | "done" = "done") => ({
    id,
    target: "explorer",
    task: `look at ${id}`,
    status,
    startedAt: "2026-12-26T00:00:00.000Z",
    carriedTurns: 0,
    ...(status === "done" ? { completedAt: "2026-12-26T00:01:00.000Z", result: "found it" } : {}),
  });
  /** A window's lists of what it saved before, as background-runtime.ts keeps them. */
  const lists = (store: ChatSessionStoreV2, recordId: string) => {
    const known = knownBackgroundTasks([]);
    return (...tasks: ReturnType<typeof task>[]) =>
      persistBackgroundTaskRecords(store, recordId, tasks, known);
  };
  const saved = async () => {
    const [record, ...more] = await new ChatSessionStoreV2(file).list();
    expect(more).toEqual([]);
    return {
      tasks: restoreBackgroundTaskRecords(record!).map(({ id, status }) => `${id} ${status}`),
      queue: restoreTuiTurnQueue(record!),
    };
  };
  const start = {
    "with a record from the start": () => {},
    "with none at its start": () => writeFileSync(path.join(project, ".omega"), "in the way"),
  };

  it.each(Object.entries(start))(
    "goes along when the record is made anew, in a chat %s",
    async (_name, prepare) => {
      prepare();
      const { store, record } = await open();
      const tasks = lists(store, record.id);
      await persistTranscript(store, record.id, history("one"));
      await tasks(task("bg-1"), task("bg-2", "running"));
      await persistTuiTurnQueue(store, record.id, { waiting: ["next"] });
      rmSync(path.join(project, ".omega"), { recursive: true });
      // This one ends while there is no folder: nobody writes the list again after the record was made.
      await tasks(task("bg-1"), task("bg-2"), task("bg-3"));
      await persistTranscript(store, record.id, history("one", "two"));
      expect(await saved()).toEqual({
        tasks: ["bg-1 done", "bg-2 done", "bg-3 done"],
        queue: { waiting: ["next"] },
      });
      // And from then on each list is written to the new record, by the id of the old one.
      await tasks(task("bg-1"), task("bg-2"), task("bg-3"), task("bg-4"));
      await persistTuiTurnQueue(store, record.id, { waiting: [] });
      await persistWorkflowReceipt(store, record.id, undefined, { failClosed: true });
      expect(await freeBackgroundTaskNumber(store, record.id, 1, false)).toBe(5);
      expect(await saved()).toEqual({
        tasks: ["bg-1 done", "bg-2 done", "bg-3 done", "bg-4 done"],
        queue: { waiting: [] },
      });
    },
  );

  it("stays with its own chat after another one was opened", async () => {
    const { store, record } = await open();
    const tasks = lists(store, record.id);
    await persistTranscript(store, record.id, history("one"));
    const other = await store.create({
      agent: AGENT,
      input: { input: "" },
      metadata: { session: "other" },
    });
    bindLiveChatSession(store, { sessionId: "other", recordId: other.id });
    await tasks(task("bg-1"));
    expect(restoreBackgroundTaskRecords((await store.get(other.id))!)).toEqual([]);
    expect(restoreBackgroundTaskRecords((await store.get(record.id))!)).toHaveLength(1);
  });
});

it("a chat without a record makes no folder in the place of a project that was removed", async () => {
  writeFileSync(path.join(project, ".omega"), "a file in the way");
  const { store, record } = await open();
  await persistTranscript(store, record.id, history("one"));
  takeChatSaveNews(record.id, PERSON);
  rmSync(project, { recursive: true });
  expect((await persistTranscript(store, record.id, history("one", "two"))).saved).toBe(false);
  expect(existsSync(project)).toBe(false);
  expect(takeChatSaveNews(record.id, PERSON)).toContain("is gone. You can go on");
});

describe("the reason of a failed save", () => {
  it("names Windows' errors and paths as they are, and no command of another system", () => {
    const at = "C:\\work\\project\\.omega\\chat-sessions.v2\\records\\r.json";
    expect(saveFailureReason(error("EPERM", at))).toBe(`permission denied (EPERM) at ${at}`);
    expect(saveFailureRepair(error("EPERM", at))).toBe("Allow writing there");
    expect(saveFailureReason(error("EBUSY", at))).toBe(
      `another program has the file open (EBUSY) at ${at}`,
    );
    expect(saveFailureReason(error("ENOSPC"), "D:\\work\\.omega")).toBe(
      "no space left on the disk (ENOSPC) at D:\\work\\.omega",
    );
  });

  it("is one printable line, also for a folder with a name that is not", () => {
    const reason = saveFailureReason(error("EACCES", "/work/\u001b[31mred\nline/.omega"));
    expect(reason).not.toMatch(/[\u0000-\u001f]/u);
    expect(saveFailureReason(new Error("anything else"))).toBe("write failed");
  });
});

describe("/export of a chat that cannot be saved", () => {
  async function exporter(isSaved: boolean) {
    const { store, record } = await open();
    if (!isSaved) vi.spyOn(store, "updateFrom").mockRejectedValue(error("ENOSPC"));
    const rows = history("our words");
    await persistTranscript(store, record.id, rows);
    let said = "";
    const commands = createSessionLifecycleSlashCommands({
      io: { stdout: { write: (text: string) => ((said += text), true) } },
      json: false,
      sessionStore: store,
      agent: AGENT,
      sessionId: "s",
      projectId: "p",
      workspaceRoot: project,
      sessionRecordId: record.id,
      history: rows,
      afterArchive: async () => undefined,
      afterDelete: async () => undefined,
      afterResume: async () => undefined,
    } as never);
    const command = commands.find(({ name }) => name === "/export")!;
    return async (line: string): Promise<string> => {
      said = "";
      await command.run(line, undefined as never);
      return said;
    };
  }

  it("writes a copy outside the project, as a new text file and never over another one", async () => {
    const run = await exporter(false);
    const copy = path.join(top, "copy.md");
    await run(`/export ${copy}`);
    expect(readFileSync(copy, "utf8")).toContain("our words");
    writeFileSync(copy, "something else");
    const refused = await run(`/export ${copy} --force`);
    expect(refused).toContain("choose another name");
    expect(refused).not.toContain("to replace it");
    expect(readFileSync(copy, "utf8")).toBe("something else");
    await run(`/export ${path.join(top, "profile")}`);
    expect(existsSync(path.join(top, "profile"))).toBe(false);
  });

  it("takes a folder, also one with blanks in its name, and never a name that is in use", async () => {
    const run = await exporter(false);
    const folder = path.join(top, "Ann Lee", "my stick");
    mkdirSync(folder, { recursive: true });
    expect(await run(`/export ${folder}`)).toContain(path.join(folder, "omega-chat.md"));
    expect(await run(`/export "${folder}/"`)).toContain(path.join(folder, "omega-chat-2.md"));
    expect(await run(`/export ${path.join(folder, "one more.txt")} --json`)).toContain('"ok":true');
    expect(readdirSync(folder).sort()).toEqual([
      "omega-chat-2.md",
      "omega-chat.md",
      "one more.txt",
    ]);
    // A stick that is not plugged in: no folder is made in its place, where the copy would only seem to be on it.
    for (const place of ["stick/", "stick/chat.md", "stick/a/b/"])
      expect(
        await run(`/export ${path.join(top, "media", place)}${place.endsWith("/") ? "/" : ""}`),
      ).toContain("name a folder that is there");
    expect(existsSync(path.join(top, "media"))).toBe(false);
  });

  it("says what helps while the chat is not saved, and what it always said afterwards", async () => {
    const run = await exporter(false);
    const refused = await run(`/export ${path.join(top, "notes")}`);
    expect(refused).toContain(
      "name a folder that is there, or a new .md or .txt file in one, with its whole path",
    );
    expect(refused).not.toContain("workspace");
    expect(await run("/export one two")).toContain("name a folder that is there");
    const saved = await exporter(true);
    expect(await saved("/export one two")).toContain("at most one workspace-relative file path");
  });

  it("offers the next free name in a home with a blank in it", async () => {
    const home = path.join(top, "Ann Lee");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const { store, record } = await open();
      vi.spyOn(store, "updateFrom").mockRejectedValue(error("EACCES", project));
      await persistTranscript(store, record.id, history("one"));
      expect(copyOfUnsavedChat(record.id)).toEqual({ file: path.join(home, "omega-chat.md") });
      writeFileSync(path.join(home, "omega-chat.md"), "of another chat");
      expect(copyOfUnsavedChat(record.id)).toEqual({ file: path.join(home, "omega-chat-2.md") });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("takes ~/ as the person's home, and never as a folder of the project", async () => {
    vi.stubEnv("HOME", top);
    vi.stubEnv("USERPROFILE", top);
    try {
      const run = await exporter(false);
      expect(await run("/export ~/tilde.md")).toContain(path.join(top, "tilde.md"));
      expect(readFileSync(path.join(top, "tilde.md"), "utf8")).toContain("our words");
      await run("/export ~/tilde.sh");
      expect(existsSync(path.join(project, "~"))).toBe(false);
      expect(existsSync(path.join(top, "tilde.sh"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stays in the project while the chat is saved", async () => {
    const run = await exporter(true);
    const copy = path.join(top, "copy.md");
    expect(await run(`/export ${copy}`)).toContain("workspace");
    expect(existsSync(copy)).toBe(false);
  });

  it("the notice names a file that this command takes", async () => {
    const { store, record } = await open();
    vi.spyOn(store, "updateFrom").mockRejectedValue(error("EACCES", project));
    await persistTranscript(store, record.id, history("one"));
    const said = takeChatSaveNews(record.id, PERSON)!;
    expect(said).toContain(`for example /export ${freeCopyIn(homedir())}.`);
    vi.spyOn(store, "updateFrom").mockRejectedValue(error("ENOSPC", project));
    await persistTranscript(store, record.id, history("one"));
    const isOneDisk = statSync(project).dev === statSync(homedir()).dev;
    expect(takeChatSaveNews(record.id, PERSON)).toContain(
      isOneDisk
        ? "/export <file> on another disk; /export alone shows the whole text here."
        : "for example /export ",
    );
  });
});

describe("what a chat ends with", () => {
  async function script(store: ChatSessionStoreV2): Promise<{ stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    await chatCommand(["--workspace", project, "--backend", "echo"], {
      env: { HOME: top, OMEGA_HOME: path.join(top, "home") },
      sessionStore: store,
      stdin: (async function* () {
        yield "first";
        yield "second";
      })(),
      stdout: { write: (text: string) => ((stdout += text), true) },
      stderr: { write: (text: string) => ((stderr += text), true) },
      isTty: false,
    });
    return { stdout, stderr };
  }

  it("a script gets no 'session saved' when there is nothing to resume, and the reason on stderr once", async () => {
    const store = new ChatSessionStoreV2(file);
    // The chat starts its record with createDeferred; a later save makes it with create. Both fail.
    vi.spyOn(store, "createDeferred").mockRejectedValue(error("ENOSPC"));
    vi.spyOn(store, "create").mockRejectedValue(error("ENOSPC"));
    const { stdout, stderr } = await script(store);
    expect(stdout).toContain("Echo: second");
    expect(stdout).not.toContain("session saved");
    expect(stderr.match(/no space left on the disk/gu)).toHaveLength(1);
    expect(stdout).not.toContain("no space left");
  });

  it("a script keeps the line of 1.x for a chat that can be resumed, and stderr says what is missing", async () => {
    const store = new ChatSessionStoreV2(file);
    const update = store.updateFrom.bind(store);
    vi.spyOn(store, "updateFrom").mockImplementation((id, patch) =>
      update(id, (current) => {
        const next = patch(current);
        if (JSON.stringify(next).includes("second")) throw error("ENOSPC");
        return next;
      }),
    );
    const { stdout, stderr } = await script(store);
    expect(stdout).toMatch(
      /session saved — resume: omega chat --continue .*\(or --session \S+\)\nKeep OMEGA_HOME set as now\.\n$/u,
    );
    expect(stderr).toContain("session saved without your last message (no space left on the disk");
  });

  it("the full screen says it while the chat runs, and its last line tells what is missing", async () => {
    const store = new ChatSessionStoreV2(file);
    vi.spyOn(store, "updateFrom").mockRejectedValue(error("ENOSPC"));
    const provider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => ({ content: "done" }),
      async *stream() {
        yield { kind: "model.stream.delta", content: "done" };
        yield { kind: "model.stream.completed", response: { content: "done" } };
      },
    } as unknown as ModelProvider;
    const live = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: store,
        workspace: project,
        stdout: new PassThrough(),
        env: { ...process.env, HOME: top, OMEGA_HOME: path.join(top, "home") },
      },
      args: ["--model", "fixture", "--no-society-auto", "--session", "s"],
      workspaceRoot: project,
    } as never);
    const said: string[] = [];
    let settled = 0;
    const nothing = (): void => {};
    try {
      await live.start({
        onMessage: ({ role, text }: { role: string; text: string }) =>
          void (role === "system" && said.push(text)),
        onStreamDelta: nothing,
        onStreamEnd: nothing,
        onTool: nothing,
        onThinking: nothing,
        onStatus: (status: { settledTurn?: boolean }) => {
          if (status.settledTurn === true) settled += 1;
        },
        onApproval: nothing,
        onModelOptions: nothing,
        onSocietyTree: nothing,
        onExit: nothing,
      } as never);
      const notices = () => said.filter((text) => text.includes("cannot be saved"));
      live.submit("one");
      await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 20_000 });
      expect(notices()[0]).toContain("This chat cannot be saved: the disk is full. You can go on.");
      await vi.waitFor(() => expect(settled).toBe(1), { timeout: 20_000 });
      live.submit("two");
      await vi.waitFor(() => expect(settled).toBe(2), { timeout: 20_000 });
      live.stop();
      expect(await live.savedOnExit?.()?.done).toBe(false);
      expect(notices()).toHaveLength(1);
      const chat = liveChatSessionRef(store);
      expect(sessionLineOnExit(chat, false)).toMatch(
        /^Not saved: no space left on the disk .*\.\n$/u,
      );
    } finally {
      await live.shutdown?.();
    }
  }, 60_000);

  describe("a message that was sent in the moment the chat closes", () => {
    async function closing(asked: readonly string[], announced: readonly (string | undefined)[]) {
      const requests: unknown[] = [];
      const provider = {
        id: "fixture",
        supports: ["text"],
        generate: async () => ({ content: "done" }),
        async *stream(request: unknown) {
          requests.push(request);
          yield { kind: "model.stream.delta", content: "done" };
          yield { kind: "model.stream.completed", response: { content: "done" } };
        },
      } as unknown as ModelProvider;
      const live = createLiveTuiController({
        io: {
          provider,
          memory: new InMemoryMemoryStore(),
          sessionStore: new ChatSessionStoreV2(file),
          workspace: project,
          stdout: new PassThrough(),
          env: { ...process.env, HOME: top, OMEGA_HOME: path.join(top, "home") },
        },
        args: ["--model", "fixture", "--no-society-auto", "--lean", "--session", "s"],
        workspaceRoot: project,
      } as never);
      let settled = 0;
      const nothing = (): void => {};
      await live.start({
        onMessage: nothing,
        onStreamDelta: nothing,
        onStreamEnd: nothing,
        onTool: nothing,
        onThinking: nothing,
        onStatus: (status: { settledTurn?: boolean }) => {
          if (status.settledTurn === true) settled += 1;
        },
        onApproval: nothing,
        onModelOptions: nothing,
        onSocietyTree: nothing,
        onExit: nothing,
      } as never);
      for (const [at, text] of asked.entries()) {
        live.submit(text);
        await vi.waitFor(() => expect(settled).toBe(at + 1), { timeout: 20_000 });
      }
      const before = requests.length;
      for (const text of announced) live.willSubmit?.(text);
      live.stop();
      const isSaved = await live.savedOnExit?.()?.done;
      // Its submit comes after that, and finds the chat closed.
      live.submit(announced.at(-1) ?? "never");
      await live.shutdown?.();
      expect(requests).toHaveLength(before);
      return isSaved;
    }

    it("is saved behind the ones before it", async () => {
      expect(await closing(["one"], ["two"])).toBe(true);
      expect(await onDisk()).toEqual(["one", "two"]);
    });

    it("is saved as the first one of a new chat", async () => {
      expect(await closing([], ["only one"])).toBe(true);
      expect(await onDisk()).toEqual(["only one"]);
    });

    it("is not saved a second time once its submit has come, and nothing is made of an empty one", async () => {
      await closing(["one"], ["two", undefined]);
      expect(await onDisk()).toEqual(["one"]);
      await closing([], ["  "]);
      expect(await onDisk()).toEqual(["one"]);
    });
  });

  it("the line that the screen wrote before its last save is replaced by what became of it", async () => {
    const controller = { savedOnExit: () => ({ now: false, done: Promise.resolve(false) }) };
    const unregister = registerTuiExitEpilogue(
      controller,
      () => `12 tokens\n${SAVE_DID_NOT_FINISH}1 waiting command was not run.\n`,
    );
    const written: string[] = [];
    const exit = createTuiExitText(
      controller,
      (text) => written.push(text),
      () => "Not saved: why.\n",
    );
    exit.read();
    unregister();
    exit.print();
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toBe("12 tokens\nNot saved: why.\n1 waiting command was not run.\n");
  });

  it("takes the place of the line below it too, which says what the command leaves out", async () => {
    const controller = { savedOnExit: () => ({ now: true, done: Promise.resolve(true) }) };
    const line = "Saved. To go on with this chat: omega -c\nKeep OMEGA_HOME set as now.\n";
    const unregister = registerTuiExitEpilogue(controller, () => `${line}another line\n`);
    const written: string[] = [];
    const exit = createTuiExitText(
      controller,
      (text) => written.push(text),
      () => line,
    );
    exit.read();
    unregister();
    exit.print();
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toBe(`${line}another line\n`);
  });
});
