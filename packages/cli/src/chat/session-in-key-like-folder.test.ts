/**
 * Chats in a folder whose name the session store masks: the saved session is found again, only sessions of that folder are
 * deleted, and a receipt says what is left. Each chat opens its own store on real files; a scripted model, no network.
 */
import {
  mkdirSync,
  mkdtempSync,
  chmodSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type DurableRunRecord, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { sessionsCommand } from "../sessions-command.js";
import { resolveProjectId } from "./agent-runtime.js";
import { pruneChatSessions } from "./session-retention.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./session-store-v2.js";
import { sessionMayBeOfProject } from "./session-project.js";

/** Two folder names that look like keys: both are stored as the same masked name. */
const KEY_LIKE = ["sk", "proj-Ab3dEf6hIj9kLm2nOp5qRs8t"].join("-");
const OTHER_KEY_LIKE = ["sk", "proj-Zy8xWv5uTs2rQp9oNm6lKj3h"].join("-");
const QUESTION = "the harbour gate is violet";

let root: string;
let workspace: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-key-folder-")));
  workspace = path.join(root, KEY_LIKE);
  mkdirSync(workspace);
  mkdirSync(path.join(root, "home"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home", ".omega"));
  vi.stubEnv("OMEGA_TELEMETRY", "0");
  vi.stubEnv("OMEGA_CHAT_STATE_DIR", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "Noted." }),
  async *stream() {
    yield { kind: "model.stream.completed", response: { content: "Noted." } };
  },
};

async function* typed(lines: readonly string[]): AsyncIterable<string> {
  yield* lines;
}

/** One chat in the folder, from its start to its end, and what it printed. */
async function chat(
  session: string,
  lines: readonly string[],
  more: readonly string[] = [],
): Promise<string> {
  let text = "";
  const code = await chatCommand(
    ["--model", "fixture", ...(session === "" ? [] : ["--session", session]), ...more],
    {
      stdout: { write: (chunk: string) => ((text += chunk), true) },
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      stdin: typed([...lines, "/exit"]),
    } as never,
  );
  expect(code).toBe(0);
  return text;
}

const recordsDir = (): string =>
  path.join(
    chatSessionStoreV2Root(path.join(workspace, ".omega", "chat-sessions.json")),
    "records",
  );
const files = (): string[] =>
  readdirSync(recordsDir()).map((name) => readFileSync(path.join(recordsDir(), name), "utf8"));
const holding = (text: string): number => files().filter((file) => file.includes(text)).length;

/** Rewrites each saved record as an earlier version left it: the masked name alone. */
function asSavedEarlier(): void {
  for (const name of readdirSync(recordsDir())) {
    const file = path.join(recordsDir(), name);
    const record = JSON.parse(readFileSync(file, "utf8")) as { metadata: Record<string, unknown> };
    delete record.metadata.projectKey;
    writeFileSync(file, JSON.stringify(record));
  }
}

const deleteReceipt = (text: string): Record<string, unknown> =>
  (
    JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!) as {
      delete: Record<string, unknown>;
    }
  ).delete;

describe("a chat in a folder whose name the session store masks", () => {
  it("finds its saved session in a later chat, and deletes it", async () => {
    await chat("one", [QUESTION]);
    expect(holding(KEY_LIKE)).toBe(0); // the name is not on disk
    expect(holding(QUESTION)).toBe(1);

    expect(await chat("one", ["/history"])).toContain(QUESTION);
    expect(readdirSync(recordsDir())).toHaveLength(1);

    const text = await chat("one", ["/delete confirm"]);
    expect(text).toContain("Deleted session one: 2 messages removed");
    expect(holding(QUESTION)).toBe(0);
  });

  it("lists and searches its sessions by the folder's own name, and no other folder's", async () => {
    await chat("one", [QUESTION]);
    const file = path.join(workspace, ".omega", "chat-sessions.json");
    const store = new ChatSessionStoreV2(file, { notify: () => undefined });
    const found = async (folder: string) =>
      (await store.searchCandidates("harbour gate", resolveProjectId([], folder))).records.length;
    expect(await found(workspace)).toBe(1);
    expect(await found(path.join(root, OTHER_KEY_LIKE))).toBe(0);
    expect(await chat("two", ["/history --all harbour gate"])).toContain("one");
  });

  it("/delete --all removes the saved sessions of the folder", async () => {
    await chat("one", [QUESTION]);
    const receipt = deleteReceipt(await chat("two", ["/delete --all confirm --json"]));
    expect(receipt).toMatchObject({ sessionsMatched: 2, sessionsCleared: 2 });
    expect(receipt).not.toHaveProperty("sessionsUnclear");
    expect(holding(QUESTION)).toBe(0);
  });

  it("keeps a session of another project with the same masked name", async () => {
    await chat("one", [QUESTION], ["--project", OTHER_KEY_LIKE]);
    expect(holding(OTHER_KEY_LIKE)).toBe(0);

    expect(await chat("one", ["/history"])).not.toContain(QUESTION);
    expect(deleteReceipt(await chat("two", ["/delete --all confirm --json"]))).not.toHaveProperty(
      "sessionsUnclear",
    );
    const store = new ChatSessionStoreV2(path.join(workspace, ".omega", "chat-sessions.json"));
    const late = new Date(Date.now() + 1000 * 24 * 3600 * 1000);
    await pruneChatSessions(store, resolveProjectId([], workspace), undefined, undefined, {
      now: late,
    });
    expect(holding(QUESTION)).toBe(1);

    expect(await chat("one", ["/history"], ["--project", OTHER_KEY_LIKE])).toContain(QUESTION);
  });

  it("opens a session an earlier version saved, and /delete --all keeps it and says so", async () => {
    await chat("one", [QUESTION]);
    asSavedEarlier();
    const receipt = deleteReceipt(await chat("two", ["/delete --all confirm --json"]));
    expect(receipt).toMatchObject({ ok: false, sessionsUnclear: 1 });
    expect(holding(QUESTION)).toBe(1);
    expect(await chat("two", ["/delete --all"])).toContain(
      "Would keep 1 session an earlier Omega saved without a readable project name",
    );

    expect(await chat("one", ["/history"])).toContain(QUESTION);
    expect(await chat("one", ["/delete confirm"])).toContain(
      "Deleted session one: 2 messages removed",
    );
    expect(holding(QUESTION)).toBe(0);
  });

  it("omega sessions rm erases the session of this folder, not the other project's", async () => {
    await chat("one", [QUESTION]);
    await chat("one", ["the lighthouse is green"], ["--project", OTHER_KEY_LIKE]);
    let text = "";
    const out = { write: (chunk: string) => ((text += chunk), true) };
    expect(
      await sessionsCommand(["rm", "one", "--confirm", "--workspace", workspace, "--json"], {
        stdout: out,
        stderr: out,
      } as never),
    ).toBeDefined();
    expect(text).toContain('"removed":1');
    expect([holding(QUESTION), holding("the lighthouse is green")]).toEqual([0, 1]);
  });

  it("does not open an earlier session of an unknown folder in a store that several folders share", () => {
    const record = {
      input: { input: "", workspaceId: "[redacted]" },
      metadata: { projectId: "[redacted]" },
    } as unknown as DurableRunRecord;
    expect(sessionMayBeOfProject(record, KEY_LIKE)).toBe(true);
    expect(sessionMayBeOfProject(record, `${KEY_LIKE}-0123456789ab`)).toBe(false);
    expect(sessionMayBeOfProject(record, "plain-folder")).toBe(false);
  });
});

describe("the receipt of /delete confirm", () => {
  it("says that nothing was deleted when the session holds no messages", async () => {
    const text = await chat("empty", ["/delete confirm"]);
    expect(text).toContain("Session empty had no saved messages, so none were deleted.");
    expect(text).not.toContain("Deleted session empty");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["one", "empty"])(
    "does not say that session %s had no messages when the file of session one cannot be read",
    async (id) => {
      await chat("one", [QUESTION]);
      const [name] = readdirSync(recordsDir());
      chmodSync(path.join(recordsDir(), name!), 0);
      const text = await chat(id, ["/delete confirm"]);
      expect(text).toContain(
        `No saved messages of session ${id} could be read, so none were deleted.`,
      );
      expect(text).not.toContain("had no saved messages");
      expect(text).not.toContain("empty record");
      expect(text).toContain(`${name}, which cannot be read`);
    },
  );

  it("names a saved session of the same name that is still there", async () => {
    await chat("one", [QUESTION]);
    const [name] = readdirSync(recordsDir());
    const copy = JSON.parse(readFileSync(path.join(recordsDir(), name!), "utf8")) as Record<
      string,
      unknown
    >;
    writeFileSync(
      path.join(recordsDir(), "run-copy.json"),
      JSON.stringify({ ...copy, id: "run-copy", createdAt: "2020-01-01T00:00:00.000Z" }),
    );
    const text = await chat("one", ["/delete confirm"]);
    expect(text).toContain("Still there: 1 saved session named one with messages.");
    expect(text).not.toContain("The session is gone");
    expect(deleteReceipt(await chat("one", ["/fork two", "/delete confirm --json"]))).toMatchObject(
      { ok: true },
    );
  });
});
