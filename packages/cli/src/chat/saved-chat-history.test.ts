import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type DurableRunRecord,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import {
  compactedHistoryOf,
  expandCompactedHistory,
  landCompactionOnLiveHistory,
} from "./compact-surface.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { beginReply, noteFilesThatCome } from "./edit-history-recorder.js";
import { stepEditHistory } from "./edit-history-step.js";
import {
  adoptSavedTranscript,
  createForkedSession,
  persistTranscript,
  resolveSessionRecord,
  restoreTranscript,
} from "./session-controls.js";
import { keepEditHistory, openEditHistory } from "./saved-edit-history.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { searchChatSessions } from "./session-search.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import type { ChatEditDelta } from "./types.js";

const agent = { id: "chat", name: "chat", instructions: "", model: "m" } as unknown as AgentSpec;
const msg = (role: "user" | "assistant", content: string): Message => ({ role, content });
const texts = (rows: readonly Message[]) => rows.map((row) => row.content);
const stacks = () => ({ undoStack: [] as ChatEditDelta[], redoStack: [] as ChatEditDelta[] });

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-saved-chat-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const openStore = () => new ChatSessionStoreV2(path.join(root, "state", "chat-sessions.json"));

/** A chat with two turns, the first of them folded. */
async function folded(store: ChatSessionStoreV2 | InMemoryDurableRunStore) {
  const record = await resolveSessionRecord(store, agent, "one", "project");
  const history = [
    msg("user", "the old question"),
    msg("assistant", "the old answer"),
    msg("user", "q2"),
    msg("assistant", "a2"),
  ];
  const summary = msg("user", `${COMPACT_SUMMARY_HEADER}\nwhat was said`);
  landCompactionOnLiveHistory(history, [...history], summary, history.slice(2));
  await persistTranscript(store, record.id, history);
  return { record, history };
}

describe("a chat after /compact that is closed and opened again", () => {
  it("still has every message for a person, and only the summary for the model", async () => {
    const { record } = await folded(openStore());
    const saved = (await openStore().get(record.id))!;
    const history = restoreTranscript(saved);

    expect(history).toHaveLength(3);
    expect(JSON.stringify(history)).not.toContain("the old");
    expect(texts(expandCompactedHistory(history))).toEqual([
      "the old question",
      "the old answer",
      "q2",
      "a2",
    ]);

    // Saved again by the next turn, it is all still there.
    const again = openStore();
    adoptSavedTranscript(again, saved, history);
    await persistTranscript(again, record.id, [
      ...history,
      msg("user", "q3"),
      msg("assistant", "a3"),
    ]);
    expect(
      expandCompactedHistory(restoreTranscript((await openStore().get(record.id))!)),
    ).toHaveLength(6);
  });

  it("shows the whole chat in /history and /export, and is found by an old word", async () => {
    const store = openStore();
    const { record, history } = await folded(store);
    let out = "";
    const commands = createSessionLifecycleSlashCommands<undefined>({
      io: { stdout: { write: (text: string) => ((out += text), true) } },
      json: true,
      sessionStore: store,
      sessionId: "one",
      sessionRecordId: record.id,
      projectId: "project",
      workspaceRoot: root,
      history,
      agent,
    } as unknown as Parameters<typeof createSessionLifecycleSlashCommands>[0]);
    const run = async (line: string) => {
      out = "";
      await commands.find((command) => command.match?.(line) === true)!.run(line, undefined);
      return JSON.parse(out) as { history?: JsonObject; export?: JsonObject };
    };
    expect((await run("/history old question --json")).history).toMatchObject({
      matches: 1,
      messages: 4,
      turns: 2,
    });
    const exported = JSON.stringify(await run("/export --json"));
    expect(exported).toContain("the old answer");
    expect(exported).not.toContain("what was said");
    expect(searchChatSessions([(await store.get(record.id))!], "old answer").sessionsMatched).toBe(
      1,
    );
  });

  it("takes the old messages along into a fork, and loses them with /delete", async () => {
    const store = openStore();
    const { record, history } = await folded(store);
    const fork = await createForkedSession(store, agent, "one", "project", history, "two");
    const copy = restoreTranscript((await store.get(fork.durableRunId!))!);
    expect(compactedHistoryOf(copy[0]!)).toHaveLength(2);

    await persistTranscript(store, record.id, [], undefined, {
      replace: true,
      deletedAt: new Date().toISOString(),
    });
    expect(JSON.stringify(await openStore().get(record.id))).not.toContain("the old");
  });
});

describe("/undo of a chat that is closed and opened again", () => {
  const at = (name: string) => path.join(root, name);
  const undo = (history: ReturnType<typeof stacks>) =>
    stepEditHistory("undo", history, { workspaceRoot: root, wholeReply: true, force: false });
  function write(history: ReturnType<typeof stacks>, name: string, text: string) {
    const reply = beginReply(1, "write it");
    const done = noteFilesThatCome({ ...history, reply: () => reply }, root, [name]);
    writeFileSync(at(name), text);
    done();
  }
  const saved = async (id: string): Promise<DurableRunRecord> => (await openStore().get(id))!;

  it("takes back what was written before", async () => {
    const store = openStore();
    const record = await resolveSessionRecord(store, agent, "one", "project");
    const history = stacks();
    openEditHistory(store, record.id, record, history);
    writeFileSync(at("a.txt"), "old\n");
    write(history, "a.txt", "new\n");
    await persistTranscript(store, record.id, [msg("user", "q"), msg("assistant", "a")]);

    const opened = stacks();
    openEditHistory(openStore(), record.id, await saved(record.id), opened);
    expect(undo(opened)?.written).toHaveLength(1);
    expect(readFileSync(at("a.txt"), "utf8")).toBe("old\n");
  });

  it("belongs to its own chat: another one has its own steps, and saves none of these", async () => {
    const store = openStore();
    const one = await resolveSessionRecord(store, agent, "one", "project");
    const two = await resolveSessionRecord(store, agent, "two", "project");
    const history = stacks();
    openEditHistory(store, one.id, one, history);
    write(history, "a.txt", "new\n");
    await persistTranscript(store, one.id, [msg("user", "q")]);
    await persistTranscript(store, two.id, [msg("user", "other")]);
    expect((await saved(two.id)).metadata?.editHistory).toBeUndefined();

    openEditHistory(store, two.id, await saved(two.id), history);
    expect(history.undoStack).toEqual([]);
    openEditHistory(store, one.id, await saved(one.id), history);
    expect(history.undoStack).toHaveLength(1);
    // A branch goes on with the steps under a record of its own.
    keepEditHistory(store, two.id, history);
    await persistTranscript(store, two.id, [msg("user", "other")]);
    expect((await saved(two.id)).metadata?.editHistory).toMatchObject({ undo: [{}] });
  });

  it("is gone with /delete, and never writes a masked key into a file", async () => {
    const store = openStore();
    const record = await resolveSessionRecord(store, agent, "one", "project");
    const history = stacks();
    openEditHistory(store, record.id, record, history);
    const key = `sk-ant-api03-${"Ab3dEf6h".repeat(11)}-AA`;
    writeFileSync(at(".env"), `ANTHROPIC_API_KEY=${key}\n`);
    write(history, ".env", "ANTHROPIC_API_KEY=\n");
    await persistTranscript(store, record.id, [msg("user", "q")]);

    const opened = stacks();
    openEditHistory(openStore(), record.id, await saved(record.id), opened);
    undo(opened);
    expect(["ANTHROPIC_API_KEY=\n", `ANTHROPIC_API_KEY=${key}\n`]).toContain(
      readFileSync(at(".env"), "utf8"),
    );

    await persistTranscript(store, record.id, [], undefined, {
      replace: true,
      deletedAt: new Date().toISOString(),
    });
    expect((await saved(record.id)).metadata?.editHistory ?? null).toBeNull();
    expect(existsSync(at(".env"))).toBe(true);
  });
});

describe("the chat itself", () => {
  /** One start of `omega chat` in the folder. The model writes a.txt when it is asked to. */
  async function start(args: readonly string[], lines: readonly string[] = []): Promise<string> {
    const env = { OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv;
    const workspace = path.join(root, "work");
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "trust",
      env,
    });
    const answer = (messages: readonly Message[]): ModelResponse =>
      messages.at(-1)?.role === "tool" ||
      !JSON.stringify(messages.filter(({ role }) => role === "user").at(-1)).includes("write it")
        ? { content: "Done." }
        : {
            content: "",
            toolCalls: [
              { id: "w", name: "file_write", arguments: { path: "a.txt", content: "new\n" } },
            ],
          };
    const provider: ModelProvider = {
      id: "fixture-saved-undo",
      supports: ["text"],
      generate: async ({ messages }) => answer(messages),
    };
    let out = "";
    await chatCommand(
      [
        "--json",
        "--model",
        provider.id,
        "--verify-gate",
        "off",
        ...(args.includes("--session") ? [] : ["--session", "s"]),
        ...args,
      ],
      {
        stdout: { write: (text: string) => ((out += text), true) },
        isTty: false,
        env,
        provider,
        workspace,
        memory: new InMemoryMemoryStore(),
        sessionStore: openStore(),
        sleep: async () => {},
        confirm: async () => true,
        ...(lines.length > 0
          ? {
              stdin: (async function* () {
                yield* lines;
              })(),
            }
          : {}),
      },
    );
    return out;
  }

  it("takes back with /undo what an earlier start wrote, and brings it back with /redo in a third", async () => {
    const file = path.join(root, "work", "a.txt");
    mkdirSync(path.dirname(file));
    writeFileSync(file, "old\n");
    await start(["write it"]);
    expect(readFileSync(file, "utf8")).toBe("new\n");
    await start([], ["/undo", "/exit"]);
    expect(readFileSync(file, "utf8")).toBe("old\n");
    await start([], ["/redo", "/exit"]);
    expect(readFileSync(file, "utf8")).toBe("new\n");
  });

  it("gives each chat its own steps when /resume goes from one to the other", async () => {
    const file = path.join(root, "work", "a.txt");
    mkdirSync(path.dirname(file));
    writeFileSync(file, "old\n");
    await start(["write it"]);
    await start(["--session", "other", "hello"]);
    await start(["--session", "other"], ["/undo", "/exit"]);
    expect(readFileSync(file, "utf8")).toBe("new\n");
    await start(["--session", "other"], ["/resume s", "/undo", "/exit"]);
    expect(readFileSync(file, "utf8")).toBe("old\n");
  });
});
