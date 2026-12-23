/**
 * Two chats whose session names look like keys, which the session store masks: opening, deleting or erasing one leaves the
 * other alone. Each chat opens its own store on real files; a scripted model, no network.
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { memoryCommand } from "../memory-command.js";
import { sessionsCommand } from "../sessions-command.js";

const FIRST = ["sk", "proj-Ab3dEf6hIj9kLm2nOp5qRs8t"].join("-");
const SECOND = ["sk", "proj-Zy8xWv5uTs2rQp9oNm6lKj3h"].join("-");
const HARBOUR = "the harbour gate is violet";
const LIGHTHOUSE = "the lighthouse is green";

let root: string;
let workspace: string;
let records: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-key-session-")));
  workspace = path.join(root, "ws");
  records = path.join(workspace, ".omega", "chat-sessions.v2", "records");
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

async function chat(session: string, lines: readonly string[]): Promise<string> {
  let text = "";
  const code = await chatCommand(["--model", "fixture", "--session", session], {
    stdout: { write: (chunk: string) => ((text += chunk), true) },
    isTty: false,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    stdin: (async function* () {
      yield* [...lines, "/exit"];
    })(),
  } as never);
  expect(code).toBe(0);
  return text;
}

const saved = (text: string): number =>
  readdirSync(records).filter((name) =>
    readFileSync(path.join(records, name), "utf8").includes(text),
  ).length;

/** The two chats, the second one newer. */
async function twoChats(): Promise<void> {
  await chat(FIRST, [HARBOUR]);
  await chat(SECOND, [LIGHTHOUSE]);
  expect([saved(FIRST), saved(SECOND)]).toEqual([0, 0]); // no name is on disk
  expect([saved(HARBOUR), saved(LIGHTHOUSE)]).toEqual([1, 1]);
}

/** As an earlier version saved them: both records name the session `[redacted]`. */
function asSavedEarlier(): void {
  for (const name of readdirSync(records)) {
    const file = path.join(records, name);
    const record = JSON.parse(readFileSync(file, "utf8")) as { metadata: Record<string, unknown> };
    record.metadata.chatSessionId = "[redacted]";
    writeFileSync(file, JSON.stringify(record));
  }
}

describe("two chats whose session names the store masks", () => {
  it("a later chat opens the one it names", async () => {
    await twoChats();
    const text = await chat(FIRST, ["/history"]);
    expect(text).toContain(HARBOUR);
    expect(text).not.toContain(LIGHTHOUSE);
    expect(readdirSync(records)).toHaveLength(2);
  });

  for (const when of ["now", "by an earlier version"] as const) {
    it(`/resume opens, and /delete confirm deletes, the one that was picked: saved ${when}`, async () => {
      await twoChats();
      if (when !== "now") asSavedEarlier();
      const text = await chat("third", ["/resume 3", "/history", "/delete confirm"]);
      expect(text).toContain(HARBOUR);
      expect(text).not.toContain(LIGHTHOUSE);
      expect([saved(HARBOUR), saved(LIGHTHOUSE)]).toEqual([0, 1]);
    });
  }

  it("a chat named by the value of a credential variable is opened again by that name", async () => {
    const [name, other] = ["harbourproject42", "lighthouseproj77"];
    vi.stubEnv("OMEGA_FIXTURE_API_KEY", name);
    vi.stubEnv("OMEGA_FIXTURE_TOKEN", other);
    await chat(name, [HARBOUR]);
    await chat(other, [LIGHTHOUSE]);
    const text = await chat(name, ["/history", "/delete confirm"]);
    expect(text).toContain(HARBOUR);
    expect(text).not.toContain(LIGHTHOUSE);
    expect([saved(HARBOUR), saved(LIGHTHOUSE), saved(name)]).toEqual([0, 1, 0]);
  });

  it("omega sessions rm erases the one it names", async () => {
    await twoChats();
    let text = "";
    const out = { write: (chunk: string) => ((text += chunk), true) };
    await sessionsCommand(["rm", FIRST, "--confirm", "--workspace", workspace, "--json"], {
      stdout: out,
      stderr: out,
    } as never);
    expect(text).toContain('"removed":1');
    expect([saved(HARBOUR), saved(LIGHTHOUSE)]).toEqual([0, 1]);
  });

  for (const [selector, field] of [
    ["--session-id", "sessionId"],
    ["--user", "ownerId"],
    ["--workspace-id", "workspaceId"],
  ] as const) {
    it(`an erase by ${selector} keeps such a name out of its receipts`, async () => {
      const store = path.join(root, "memory.json");
      const receipts = path.join(root, "receipts");
      const named = FIRST;
      await new FileMemoryStore(store).put({
        scope: "session",
        content: HARBOUR,
        tags: [],
        importance: 0.5,
        metadata: {},
        sessionId: "harbour",
        [field]: named,
      } as never);
      let text = "";
      const out = { write: (chunk: string) => ((text += chunk), true) };
      await memoryCommand(
        ["erase", "--store", store, selector, named, "--receipt-dir", receipts, "--json"],
        { stdout: out, stderr: out } as never,
      );
      const files = readdirSync(receipts);
      expect(files, text).toHaveLength(1);
      const receipt = readFileSync(path.join(receipts, files[0]!), "utf8");
      expect(JSON.parse(receipt)).toHaveProperty("requestedBy");
      expect(receipt).not.toContain(named);
    });
  }

  it("/fork to such a name keeps both sessions", async () => {
    await chat(FIRST, [HARBOUR]);
    await chat("plain", [LIGHTHOUSE, `/fork ${SECOND}`, "/delete confirm"]);
    expect([saved(HARBOUR), saved(LIGHTHOUSE)]).toEqual([1, 1]);
  });
});
