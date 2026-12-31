/** What a person said before a `/compact` is saved with the summary: an erase of the chat looks there too. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, Message } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eraseChatSessions } from "./chat-session-erasure.js";
import { COMPACT_SUMMARY_HEADER } from "./chat/auto-compaction.js";
import { setCompactedHistory } from "./chat/compact-surface.js";
import {
  createForkedSession,
  persistTranscript,
  resolveSessionRecord,
} from "./chat/session-controls.js";
import {
  createSessionLifecycleSlashCommands,
  type SessionLifecycleSlashCommandInput,
} from "./chat/session-lifecycle-surface.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { sessionsCommand } from "./sessions-command.js";

const { asked } = vi.hoisted(() => ({ asked: [] as (readonly string[])[] }));
vi.mock("./chat-words-left.js", async (original) => {
  const actual = await original<typeof import("./chat-words-left.js")>();
  return {
    ...actual,
    findChatWordsLeft: (erased: Parameters<typeof actual.findChatWordsLeft>[0]) => {
      asked.push(erased.typed);
      return actual.findChatWordsLeft(erased);
    },
  };
});

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
};
const OLD: readonly Message[] = [
  { role: "user", content: "Where does the grey walrus live?" },
  { role: "assistant", content: "The grey walrus lives on the ice." },
];
const NEW: readonly Message[] = [
  { role: "user", content: "And the quokka?" },
  { role: "assistant", content: "On an island." },
];

let root = "";
let app = "";
beforeEach(() => {
  asked.length = 0;
  root = mkdtempSync(path.join(tmpdir(), "omega-behind-summary-"));
  app = path.join(root, "app");
  mkdirSync(path.join(app, ".omega"), { recursive: true });
  const home = path.join(root, "home");
  const env = {
    HOME: home,
    USERPROFILE: home,
    OMEGA_HOME: path.join(root, "omega"),
    OMEGA_BRAIN_DIR: undefined,
    OMEGA_STATE_DIR: undefined,
    OMEGA_CHAT_STATE_DIR: undefined,
    OMEGA_TRAJECTDB_AUTODETECT: "0",
    OMEGA_TRAJECTDB_URL: undefined,
    TRAJECTDB_URL: undefined,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const storePath = () => path.join(app, ".omega", "chat-sessions.json");
const openStore = () => new ChatSessionStoreV2(storePath(), { notify: () => undefined });

/** The chat after a `/compact` that folded its first turn. */
function compacted(): Message[] {
  const summary: Message = { role: "user", content: `${COMPACT_SUMMARY_HEADER}\nAnimals.` };
  setCompactedHistory(summary, OLD);
  return [summary, ...NEW];
}

it("does not call a chat erased while a fork still has its words behind a summary", async () => {
  const store = openStore();
  const record = await resolveSessionRecord(store, agent, "one", "app");
  await persistTranscript(store, record.id, [...OLD, ...NEW]);
  const fork = await createForkedSession(store, agent, "one", "app", [...OLD, ...NEW], "two");
  await persistTranscript(store, fork.durableRunId!, compacted(), undefined, { replace: true });
  const receipts = path.join(root, "receipts");
  mkdirSync(receipts);

  const [receipt] = await eraseChatSessions(
    storePath(),
    [(await openStore().get(record.id))!],
    receipts,
    { reason: "test", requestedBy: "test" },
  );
  expect(receipt).toMatchObject({ erased: true, verified: false, heldBy: ["session two"] });
});

it("looks for the words behind a summary with omega sessions rm", async () => {
  const store = openStore();
  const record = await resolveSessionRecord(store, agent, "one", "app");
  await persistTranscript(store, record.id, compacted());

  const io = { stdout: { write: () => true }, stderr: { write: () => true } };
  const code = await sessionsCommand(["rm", "one", "--confirm", "--json"], {
    ...io,
    env: process.env,
    workspace: app,
  });
  expect(code).toBe(0);
  expect(asked.at(-1)).toContain(OLD[0]!.content);
});

it("looks for them with /delete, of this chat and of a saved one", async () => {
  const store = openStore();
  const record = await resolveSessionRecord(store, agent, "one", "app");
  const saved = await resolveSessionRecord(store, agent, "saved", "app");
  const history = compacted();
  await persistTranscript(store, record.id, history);
  await persistTranscript(store, saved.id, compacted());
  const typed: (readonly string[])[] = [];
  const commands = createSessionLifecycleSlashCommands<object>({
    io: { stdout: { write: () => true }, env: process.env },
    json: true,
    sessionStore: store,
    sessionId: "one",
    sessionRecordId: record.id,
    projectId: "app",
    workspaceRoot: app,
    history,
    afterArchive: async () => undefined,
    afterDelete: async () => undefined,
    afterResume: async () => undefined,
    wordsLeft: (_session: string, words: readonly string[]) => void typed.push(words),
  } as unknown as SessionLifecycleSlashCommandInput);
  for (const line of ["/delete saved confirm", "/delete confirm"])
    await commands.find(({ match }) => match?.(line) === true)!.run(line, {});
  expect(typed).toHaveLength(2);
  for (const words of typed) expect(words).toContain(OLD[0]!.content);
});
