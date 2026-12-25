/**
 * What is left on disk when a remembered fact is deleted. A real chat remembers a fact and forks, in line mode and in the
 * full-screen terminal, each with its own store files. Then the fact is deleted, by `/delete --all confirm` or by one of the ways to
 * erase one memory, and every file under the project and the home is searched for it. Only what the receipt names may still hold
 * it. A scripted model, no network, synthetic text.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import {
  FileMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createChatUploadAttachmentStore,
  uploadLibraryRoot,
} from "./browser-upload-attachments.js";
import { chatCommand } from "../chat-command.js";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { memoryCommand } from "../memory-command.js";
import { registerLiveSession } from "./live-sessions.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./tui/types.js";

const PROJECT = "p-delete";
/** Only the model writes it, as the argument of `remember`: no prompt holds it. */
const FACT = "The spare key hangs behind the zebrafinch cage";
const NEEDLE = "zebrafinch";
const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

let root: string;
let workspace: string;
let env: NodeJS.ProcessEnv;
let controller: ChatTuiController | undefined;

/** The rows as if the folder had been in another place when they were written. In JSON text a Windows path has its backslashes doubled. */
function asOfFolderBefore(rows: string): string {
  const inJson = (folder: string) => JSON.stringify(folder).slice(1, -1);
  const moved = rows.replaceAll(inJson(workspace), inJson(path.join(root, "before")));
  expect(moved).not.toBe(rows);
  return moved;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-delete-all-")));
  workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
    OMEGA_TELEMETRY: "0",
  };
  for (const key of ["HOME", "OMEGA_HOME", "OMEGA_TELEMETRY"]) vi.stubEnv(key, env[key]);
  for (const key of [
    "OMEGA_BRAIN_DIR",
    "OMEGA_CHAT_STATE_DIR",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
  ])
    vi.stubEnv(key, undefined);
});

afterEach(async () => {
  await (controller?.shutdown?.() ?? Promise.resolve(controller?.stop()));
  controller = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** Remembers the fact on the turn that asks for it, and keeps the instructions of each request. */
class RememberModel implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly instructions: string[] = [];
  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id !== "omega-chat") return SKEPTIC;
    this.instructions.push(String(request.agent.instructions));
    const lastUser = request.messages.map(({ role }) => role).lastIndexOf("user");
    const answered = request.messages.slice(lastUser + 1).some(({ role }) => role === "tool");
    const asked = String(request.messages[lastUser]?.content);
    if (answered) return { content: "Noted." };
    if (asked.includes("note where the key is"))
      return {
        content: "",
        toolCalls: [{ id: "c-1", name: "remember", arguments: { fact: FACT } }],
      };
    if (asked.includes("Forget it"))
      return {
        content: "",
        toolCalls: [{ id: "c-2", name: "forget", arguments: { query: FACT } }],
      };
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

/** Every file under the projects and the home that holds `text`, relative to the test's folder. */
function filesWith(text: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text))
    .map((file) => path.relative(root, file))
    .sort();
}

const filesWithTheFact = () => filesWith(NEEDLE);
const RUNS = path.join("home", ".omega", "trajectories", "trajectories.jsonl");

const TURNS = ["Please note where the key is.", "What did I ask you?"] as const;
const brainFile = () => path.join(root, "home", ".omega", "brain", "insights-brain.json");
const BRAIN = path.join("home", ".omega", "brain", "insights-brain.json");
const memoryFile = () => path.join(workspace, ".omega", "chat-memory.json");
const facts = async () =>
  (await new FileMemoryStore(memoryFile()).list(undefined, { allTenants: true })).filter(
    ({ content }) => content === FACT,
  );

interface BrainEntry {
  record: { id: string; content: string; metadata: Record<string, unknown> };
  [field: string]: unknown;
}
function editBrain(change: (entries: BrainEntry[]) => BrainEntry[]): void {
  const state = JSON.parse(readFileSync(brainFile(), "utf8")) as { entries: BrainEntry[] };
  writeFileSync(brainFile(), JSON.stringify({ ...state, entries: change(state.entries) }));
}
const brainEntries = () =>
  (JSON.parse(readFileSync(brainFile(), "utf8")) as { entries: BrainEntry[] }).entries;

/** The memory store is sealed, so a search of the file cannot see into it: this reads its records and its operation log. */
async function memoryStillHolds(text = NEEDLE): Promise<boolean> {
  const store = new FileMemoryStore(memoryFile());
  return JSON.stringify([
    await store.list(undefined, { allTenants: true }),
    await store.listOperations(),
  ]).includes(text);
}

/** One line-mode chat. A step is a line, or something done between two lines. */
async function lineChat(
  steps: readonly (string | (() => unknown))[],
  model = new RememberModel(),
  args: readonly string[] = [],
  folder = workspace,
  beside: string[] = [],
): Promise<string> {
  let text = "";
  const code = await chatCommand(
    ["--no-tui", "--model", "fixture", ...args, "--project", PROJECT], // the first --project counts
    {
      stdout: { write: (chunk: string) => ((text += chunk), true) },
      stderr: { write: (chunk: string) => beside.push(chunk) > 0 },
      stdin: (async function* () {
        for (const step of steps) {
          if (typeof step === "string") yield step;
          else await step();
        }
      })(),
      isTty: false,
      color: false,
      env,
      workspace: folder,
      provider: model,
    },
  );
  expect(code).toBe(0);
  return text;
}
/** A chat in the full-screen terminal, with what it shows. */
async function fullScreen(model = new RememberModel()) {
  const status: Partial<TuiStatus>[] = [];
  const messages: string[] = [];
  const nothing = () => {};
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message.text),
    onStatus: (item) => status.push(item),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  const live = createLiveTuiController({
    io: { env, provider: model, workspace },
    args: ["--model", "fixture", "--project", PROJECT],
    workspaceRoot: workspace,
  });
  controller = live;
  await live.start(handlers);
  const turn = async (line: string) => {
    const settled = () => status.filter((item) => item.settledTurn === true).length;
    const start = settled();
    live.setWorkflowMode?.("direct");
    live.submit(line);
    await vi.waitFor(() => expect(settled()).toBeGreaterThan(start), { timeout: 30_000 });
  };
  const slash = async (line: string, answer: RegExp) => {
    live.dispatchSlash?.(line);
    await vi.waitFor(() => expect(messages.join("\n")).toMatch(answer), { timeout: 30_000 });
  };
  return { live, messages, turn, slash };
}

const receiptOf = (text: string) => text.slice(text.indexOf("Deleted project history"));

/** Every stored chat session, as text. */
const sessionRecords = () => {
  const folder = path.join(workspace, ".omega", "chat-sessions.v2", "records");
  return readdirSync(folder).map((name) => readFileSync(path.join(folder, name), "utf8"));
};

it.each(["/fork", "/new", "/delete confirm"])(
  "a session stored after %s holds no memory brief, and the model still gets one",
  async (command) => {
    const model = new RememberModel();
    await lineChat([...TURNS, command, "And now?"], model);
    const last = model.instructions.at(-1)!;
    expect(last).toContain(LIVING_BRIEF_MARKER);
    expect(last).toContain(NEEDLE);
    const stored = sessionRecords();
    expect(stored.length).toBeGreaterThan(0);
    for (const record of stored) {
      expect(record).not.toContain(LIVING_BRIEF_MARKER);
      expect(record).not.toContain(NEEDLE);
    }
  },
  120_000,
);

/** On this route the brief and the recalled facts go behind the question, and stay in the conversation the chat keeps. */
class HintKeepingModel extends RememberModel {
  readonly keepsTurnHints = true;
  readonly route = { providerId: "anthropic", endpointId: "api", modelId: "fixture" } as const;
  readonly hints: string[] = [];
  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    for (const { role, content } of request.messages)
      if (role === "system" && typeof content === "string") this.hints.push(content);
    yield* super.stream(request);
  }
}

it("a fact that a route keeps in the conversation is in no saved session, and in no file after /delete --all", async () => {
  vi.stubEnv("ANTHROPIC_BASE_URL", undefined);
  const model = new HintKeepingModel();
  const text = await lineChat(
    [
      ...TURNS,
      "/fork",
      "And now?",
      () => expect(filesWithTheFact(), "no saved session and no recorded turn").toEqual([BRAIN]),
      "/delete --all confirm",
    ],
    model,
  );
  expect(model.hints.join("\n"), "the conversation holds the fact").toContain(NEEDLE);
  expect(receiptOf(text)).not.toContain("NOT erased");
  expect(filesWithTheFact()).toEqual([]);
  expect(await memoryStillHolds()).toBe(false);
}, 120_000);

const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 58>>stream
BT /F1 12 Tf 20 100 Td (The badge number is 4417.) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;

describe("after /delete --all confirm no file holds a remembered fact", () => {
  it("in line mode, also after /fork, and the brief is still sent to the model", async () => {
    const model = new RememberModel();
    const text = await lineChat(
      [
        ...TURNS,
        "/fork",
        "And now?",
        () =>
          expect(filesWithTheFact(), "the copy that must go, and no saved session").toEqual([
            BRAIN,
          ]),
        "/delete --all confirm",
      ],
      model,
    );
    expect(
      model.instructions.some(
        (sent) => sent.includes(LIVING_BRIEF_MARKER) && sent.includes(NEEDLE),
      ),
      "the brief quotes the fact",
    ).toBe(true);
    expect(receiptOf(text)).toMatch(/2\/2 sessions cleared and (\d+)\/\1 memory records erased/u);
    expect(receiptOf(text)).not.toContain("NOT erased");
    expect(receiptOf(text)).not.toContain("could not be verified");
    expect(filesWithTheFact()).toEqual([]);
    expect(await memoryStillHolds()).toBe(false);
    expect(await memoryStillHolds(TURNS[0]), "the turns kept for the session").toBe(false);
    expect(await memoryStillHolds(TURNS[1])).toBe(false);
  }, 120_000);

  it("in the full-screen terminal, also after /fork", async () => {
    const { live, messages, turn, slash } = await fullScreen();
    for (const line of TURNS) await turn(line);
    await slash("/fork", /fork/iu);
    await turn("And now?");
    expect(filesWithTheFact()).toEqual([BRAIN]);
    await slash("/delete --all confirm", /Deleted project history/u);
    await live.shutdown?.();
    controller = undefined;
    expect(receiptOf(messages.join("\n"))).toMatch(
      /2\/2 sessions cleared and (\d+)\/\1 memory records erased/u,
    );
    expect(filesWithTheFact()).toEqual([]);
    expect(await memoryStillHolds()).toBe(false);
    expect(await memoryStillHolds(TURNS[0]), "the turns kept for the session").toBe(false);
    expect(await memoryStillHolds(TURNS[1])).toBe(false);
  }, 120_000);

  it("clears a session saved with the brief by an earlier version, and a copy that does not name its memory", async () => {
    const records = path.join(workspace, ".omega", "chat-sessions.v2", "records");
    const text = await lineChat([
      ...TURNS,
      () => {
        for (const name of readdirSync(records)) {
          const file = path.join(records, name);
          const record = JSON.parse(readFileSync(file, "utf8")) as {
            agent: { instructions: string };
          };
          record.agent.instructions += `\n\n${LIVING_BRIEF_MARKER}\n${FACT}\n`;
          writeFileSync(file, JSON.stringify(record));
        }
        editBrain((entries) =>
          entries.map((entry) => {
            delete entry.record.metadata["memoryId"];
            return entry;
          }),
        );
        expect(filesWithTheFact().length).toBeGreaterThan(1);
      },
      "/delete --all confirm",
    ]);
    expect(receiptOf(text)).not.toContain("NOT erased");
    expect(filesWithTheFact()).toEqual([]);
  }, 120_000);

  it("leaves the copies of other sessions and the notes from other sources, and names the notes of a deleted session", async () => {
    const kept: string[] = [];
    const text = await lineChat([
      ...TURNS,
      () =>
        editBrain((entries) => {
          const own = entries[0]!;
          const copy = (id: string, metadata: Record<string, unknown>): BrainEntry => {
            kept.push(id);
            return {
              ...own,
              assocEdges: [],
              record: { ...own.record, id, metadata: { ...own.record.metadata, ...metadata } },
            };
          };
          return [
            ...entries,
            copy("mem_other_project", {
              memoryId: "mem_of_another_project",
              sessionId: "chat-other",
            }),
            copy("mem_other_unnamed", { memoryId: undefined, sessionId: "chat-other" }),
            copy("mem_team_note", { memoryId: undefined, source: "society-chat" }),
          ];
        }),
      "/delete --all confirm",
    ]);
    expect(brainEntries().map(({ record }) => record.id)).toEqual(kept);
    expect(receiptOf(text)).toContain(
      `Still there: 1 note from these sessions in the shared brain (${path.join("~", ".omega", "brain", "insights-brain.json")}; delete them there).`,
    );
  }, 120_000);

  it("leaves a prompt in no file, the recorded turns included", async () => {
    const text = await lineChat([
      "My salary is 90000 quokkas",
      "hi",
      "/delete --all confirm",
      "/delete --all confirm --json",
    ]);
    const left = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => readFileSync(file).includes("quokkas"))
      .map((file) => path.relative(root, file));
    expect(left).toEqual([]);
    expect(receiptOf(text)).not.toContain("Still there");
    const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!)
      .delete as { ok: boolean };
    expect(answer).toMatchObject({ ok: true });
    expect(answer).not.toHaveProperty("stillThere");
  }, 120_000);

  it("erases the recorded turns of every session it removed, and leaves those of a kept session", async () => {
    // The other project has a session of the same name, and its turns are in the same file.
    const other = path.join(root, "other");
    mkdirSync(other);
    execFileSync("git", ["-C", other, "init", "--quiet"], { stdio: "ignore" });
    const named = ["--session", "main"];
    await lineChat(["the kept quagga"], new RememberModel(), named, other);
    const text = await lineChat(
      [
        "the first pangolin",
        "/new",
        "the second pangolin",
        () => expect(filesWith("pangolin")).toContain(RUNS),
        "/delete --all confirm --json",
      ],
      new RememberModel(),
      named,
    );
    expect(filesWith("pangolin")).toEqual([]);
    expect(await memoryStillHolds("pangolin")).toBe(false);
    expect(filesWith("quagga")).toContain(RUNS);
    const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!)
      .delete as Record<string, unknown>;
    expect(answer).toMatchObject({
      ok: false,
      sessionsCleared: 2,
      turnRecordsErased: 2,
      turnRecordsElsewhere: 1,
    });
    expect(answer).not.toHaveProperty("stillThere");
  }, 120_000);

  /** What `/delete --all confirm --json` answers in a new chat. */
  const deleteAllAgain = async (args: readonly string[] = []): Promise<Record<string, unknown>> => {
    const text = await lineChat(["/delete --all confirm --json"], new RememberModel(), args);
    return JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!)
      .delete as Record<string, unknown>;
  };

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "a delete that cannot change the recorded turns does not answer ok",
    async () => {
      const file = path.join(root, RUNS);
      const text = await lineChat(
        ["the kept pangolin", () => chmodSync(file, 0o000), "/delete confirm --json"],
        new RememberModel(),
      );
      chmodSync(file, 0o600);
      const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!);
      expect(answer.delete).toMatchObject({ ok: false, turnRecordsKept: "EACCES" });
      expect(readFileSync(file, "utf8")).toContain("pangolin");
    },
    120_000,
  );

  it("a chat that is open while its sessions are erased writes nothing of them again", async () => {
    const erase = async (): Promise<void> => {
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(workspace);
      try {
        const args = ["erase", "--user", "dana", "--transcripts", "--blocks", "--json"];
        await memoryCommand([...args, "--store", memoryFile()], {
          stdin: (async function* () {})(),
          stdout: { write: () => true },
        });
      } finally {
        cwd.mockRestore();
      }
      expect(filesWith("pangolin")).toEqual([]);
    };
    const text = await lineChat(
      ["the erased pangolin", erase, "Something else.", "/fork", "And now?"],
      new RememberModel(),
      ["--user", "dana"],
    );
    expect(filesWith("pangolin")).toEqual([]);
    expect(text).toContain("this chat's saved session was deleted by another command or window");
  }, 120_000);

  it("names the recorded turns of a session that an earlier version saved masked, and its rows not", async () => {
    await lineChat(["the masked pangolin"], new RememberModel(), ["--session", "kinkajou"]);
    const file = path.join(root, RUNS);
    const credential = ["postgres", "dev"].join("-");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll("kinkajou", `${credential}-7`));
    const records = filesWith("kinkajou").filter((name) => name.includes("chat-sessions"));
    for (const name of records)
      writeFileSync(
        path.join(root, name),
        readFileSync(path.join(root, name), "utf8").replaceAll("kinkajou", "[redacted]-7"),
      );
    vi.stubEnv("DB_PASSWORD", credential);
    const left = { ok: false, turnRecordsErased: 0, turnRecordsUnclear: 1 };
    expect(await deleteAllAgain()).toMatchObject(left);
    expect(await deleteAllAgain()).toMatchObject(left);
    expect(filesWith("pangolin")).toEqual([RUNS]);
  }, 120_000);

  /** The rows as releases wrote them that did not name the project. */
  const earlierRows = (runs = RUNS): void => {
    const file = path.join(root, runs);
    const rows = readFileSync(file, "utf8");
    writeFileSync(file, rows.replace(/,"projectKey":"project-key:[0-9a-f]{64}"/gu, ""));
  };

  it.each(["/delete confirm", "/delete --all confirm"])(
    "%s tells the recorded turns of two projects of the folder apart by the project they name",
    async (command) => {
      const named = ["--session", "kinkajou"];
      await lineChat(["the other pangolin"], new RememberModel(), [
        ...named,
        "--project",
        "p-other",
      ]);
      const text = await lineChat(
        ["the first pangolin", `${command} --json`],
        new RememberModel(),
        named,
      );
      const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!);
      expect(answer.delete).toMatchObject({ ok: true, turnRecordsErased: 1 });
      expect(answer.delete).not.toHaveProperty("turnRecordsUnclear");
      expect(filesWith("the first pangolin")).toEqual([]);
      expect(filesWith("the other pangolin")).toContain(RUNS);
      // A folder in another place with the same project id has rows of its own.
      const rows = readFileSync(path.join(root, RUNS), "utf8");
      const moved = asOfFolderBefore(rows);
      writeFileSync(path.join(root, RUNS), moved);
      const other = [...named, "--project", "p-other"];
      expect(await lineChat([command], new RememberModel(), other)).toContain("in another folder");
      expect(readFileSync(path.join(root, RUNS), "utf8")).toBe(moved);
    },
    120_000,
  );

  it.each(["/delete confirm --json", "/delete --all confirm --json"])(
    "%s keeps the recorded turns of a session with the same name in another project of the folder, when they name no project",
    async (command) => {
      const named = ["--session", "kinkajou"];
      await lineChat(["the other pangolin"], new RememberModel(), [
        ...named,
        "--project",
        "p-other",
      ]);
      const answer = async (steps: string[], args: string[]): Promise<Record<string, unknown>> => {
        const text = await lineChat(
          [...steps, () => earlierRows(), command],
          new RememberModel(),
          args,
        );
        return JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!).delete;
      };
      // Neither row says which project it is of: both stay, and the answer counts them.
      expect(await answer(["the first pangolin"], named)).toMatchObject({
        ok: false,
        turnRecordsErased: 0,
        turnRecordsUnclear: 2,
      });
      const rows = readFileSync(path.join(root, RUNS), "utf8");
      expect(rows).toContain("the other pangolin");
      // Rows of the name in another folder are counted by themselves, as without the other project.
      writeFileSync(path.join(root, RUNS), asOfFolderBefore(rows));
      expect(await answer([], named)).toMatchObject({ ok: false, turnRecordsElsewhere: 2 });
      writeFileSync(path.join(root, RUNS), rows);
      // With one session of the name left, they can only be its own.
      expect(await answer([], [...named, "--project", "p-other"])).toMatchObject({
        ok: true,
        turnRecordsErased: 2,
      });
      expect(filesWith("pangolin")).toEqual([]);
    },
    120_000,
  );

  it("keeps the recorded turns of a session whose name another running chat of the folder has open", async () => {
    // The other window may be of another project and have nothing saved yet. The parent process stands in for it.
    const open = (folder: string) =>
      registerLiveSession({
        sessionId: "kinkajou",
        workspace: folder,
        surface: "line",
        env: process.env,
        pid: process.ppid,
      });
    const deleteOne = async (): Promise<Record<string, unknown>> => {
      const text = await lineChat(
        ["the open pangolin", () => earlierRows(), "/delete confirm --json"],
        new RememberModel(),
        ["--session", "kinkajou", "--shared"],
      );
      return JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!).delete;
    };
    // An older chat of the name in another folder does not hide it.
    const older = registerLiveSession({
      sessionId: "kinkajou",
      workspace: root,
      surface: "line",
      env: process.env,
      pid: 1,
      now: () => new Date(Date.now() - 60_000),
    });
    const window = open(workspace);
    const kept = { ok: false, turnRecordsErased: 0, turnRecordsUnclear: 1 };
    expect(await deleteOne()).toMatchObject(kept);
    expect(filesWith("the open pangolin")).toEqual([RUNS]);
    window.close();
    older.close();
    // A chat in another folder has rows of its own.
    const elsewhere = open(root);
    expect(await deleteOne()).toMatchObject({ turnRecordsErased: 2 });
    elsewhere.close();
    expect(filesWith("the open pangolin")).toEqual([]);
  }, 120_000);

  it.runIf(process.getuid?.() !== 0 && process.platform !== "win32")(
    "keeps the recorded turns of a deleted session when a saved session cannot be read",
    async () => {
      await lineChat(["the other pangolin"], new RememberModel(), ["--session", "wombat"]);
      const [record] = filesWith("the other pangolin").filter((name) => name.includes("records"));
      const file = path.join(root, record!);
      const text = await lineChat(
        [
          "the first pangolin",
          () => earlierRows(),
          () => chmodSync(file, 0o000),
          "/delete confirm --json",
        ],
        new RememberModel(),
        ["--session", "kinkajou"],
      );
      chmodSync(file, 0o600);
      const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!);
      expect(answer.delete).toMatchObject({
        ok: false,
        turnRecordsErased: 0,
        turnRecordsUnclear: 1,
      });
      expect(readFileSync(path.join(root, RUNS), "utf8")).toContain("the first pangolin");
    },
    120_000,
  );

  it("keeps the recorded turns of a deleted session when the list of open chats cannot be read", async () => {
    const live = path.join(root, "home", ".omega", "live-sessions");
    const text = await lineChat(
      [
        "the first pangolin",
        () => earlierRows(),
        () => {
          rmSync(live, { recursive: true, force: true });
          writeFileSync(live, "SYNTH");
        },
        "/delete confirm --json",
      ],
      new RememberModel(),
      ["--session", "kinkajou"],
    );
    const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!);
    expect(answer.delete).toMatchObject({
      ok: false,
      turnRecordsErased: 0,
      turnRecordsUnclear: 1,
    });
    expect(readFileSync(path.join(root, RUNS), "utf8")).toContain("the first pangolin");
  }, 120_000);

  it("keeps the recorded turns of another project's session when the user's name looks like a key", async () => {
    const user = ["--session", "kinkajou", "--user", ["sk", "synthetic1234567890abcdef"].join("-")];
    await lineChat(["the other pangolin"], new RememberModel(), [...user, "--project", "p-other"]);
    const [runs] = filesWith("the other pangolin").filter((name) => name.includes("trajectories"));
    const text = await lineChat(
      ["the first pangolin", () => earlierRows(runs), "/delete confirm --json"],
      new RememberModel(),
      user,
    );
    const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!);
    expect(answer.delete).toMatchObject({ ok: false, turnRecordsErased: 0, turnRecordsUnclear: 2 });
    expect(readFileSync(path.join(root, runs!), "utf8")).toContain("the other pangolin");
  }, 120_000);

  it("a note of an earlier build that names no project erases nothing", async () => {
    await lineChat(["the noted pangolin"], new RememberModel(), [
      "--session",
      "kinkajou",
      "--project",
      "p-other",
    ]);
    const user = createHash("sha256").update("[null]").digest("hex");
    writeFileSync(
      path.join(workspace, ".omega", "deleted-turn-records.json"),
      JSON.stringify({ sessions: [{ name: "kinkajou", own: true, user }] }),
    );
    expect(await deleteAllAgain()).not.toHaveProperty("turnRecordsErased");
    expect(filesWith("the noted pangolin")).toContain(RUNS);
  }, 120_000);

  it("a delete of everything names the uploads that stay", async () => {
    const uploads = createChatUploadAttachmentStore({
      persistenceRoot: uploadLibraryRoot(workspace),
    });
    uploads.add({ name: "gate.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) });
    const stillThere = ["uploaded files (.omega/artifacts; /artifacts delete <name> removes one)"];
    expect(await deleteAllAgain()).toMatchObject({ ok: false, stillThere });
    expect(uploads.openSaved?.("gate.png")).toBeDefined();
    expect(uploads.deleteSaved?.("gate.png")).toBe(true);
    const after = await deleteAllAgain();
    expect(after).toMatchObject({ ok: true });
    expect(after).not.toHaveProperty("stillThere");
  }, 120_000);

  it("a second delete of everything still names the recorded turns the first one left", async () => {
    // The rows of a session from before its folder was moved: nothing of the session itself is left to find them by.
    await lineChat(["the moved pangolin"], new RememberModel(), ["--session", "kinkajou"]);
    const rows = readFileSync(path.join(root, RUNS), "utf8");
    writeFileSync(path.join(root, RUNS), asOfFolderBefore(rows));
    expect(filesWith("pangolin")).toContain(RUNS);
    const left = { ok: false, turnRecordsErased: 0, turnRecordsElsewhere: 1 };
    expect(await deleteAllAgain()).toMatchObject(left);
    expect(await deleteAllAgain()).toMatchObject(left);
    // Another user's delete says nothing about them, and neither does one of another project of the folder.
    for (const other of [
      ["--user", "dana"],
      ["--project", "p-other"],
    ])
      expect(await deleteAllAgain(other)).not.toHaveProperty("turnRecordsElsewhere");
    expect(await deleteAllAgain()).toMatchObject(left);
    expect(filesWith("pangolin")).toEqual([RUNS]);
    // Moved back, they are this project's, and they go.
    writeFileSync(path.join(root, RUNS), rows);
    expect(await deleteAllAgain()).toMatchObject({ ok: true, turnRecordsErased: 1 });
    expect(filesWith("pangolin")).toEqual([]);
    expect(filesWith("kinkajou")).toEqual([]);
    expect(await deleteAllAgain()).not.toHaveProperty("turnRecordsErased");
  }, 120_000);

  it("a delete of everything keeps the recorded turns of a chat that is open under a name deleted before", async () => {
    await lineChat(["the moved pangolin"], new RememberModel(), ["--session", "kinkajou"]);
    const rows = readFileSync(path.join(root, RUNS), "utf8");
    const moved = asOfFolderBefore(rows);
    writeFileSync(path.join(root, RUNS), moved);
    expect(await deleteAllAgain()).toMatchObject({ turnRecordsErased: 0, turnRecordsElsewhere: 1 });
    // A new chat takes the name. The parent process stands in for its window.
    await lineChat(["the open pangolin"], new RememberModel(), ["--session", "kinkajou"]);
    const both = readFileSync(path.join(root, RUNS), "utf8");
    const window = registerLiveSession({
      sessionId: "kinkajou",
      workspace,
      surface: "line",
      env: process.env,
      pid: process.ppid,
    });
    const kept = { ok: false, turnRecordsErased: 0, turnRecordsOpen: 2 };
    const shared = ["--shared"]; // the window is open in the same folder
    expect(await deleteAllAgain(shared)).toMatchObject({ ...kept, sessionsOpen: 1 });
    expect(await deleteAllAgain(shared)).toMatchObject(kept);
    expect(readFileSync(path.join(root, RUNS), "utf8")).toContain(both);
    expect(await lineChat(["/delete --all confirm"], new RememberModel(), shared)).toContain(
      "Kept 2 records of past turns in trajectories.jsonl: a session of the same name is open",
    );
    window.close();
    // The one from before is still named, and it stays noted.
    const last = { ok: false, turnRecordsErased: 1, turnRecordsElsewhere: 1 };
    expect(await deleteAllAgain()).toMatchObject(last);
    expect(readFileSync(path.join(root, RUNS), "utf8")).toBe(moved);
  }, 120_000);

  it.runIf(process.getuid?.() !== 0)(
    "a second delete of everything erases the recorded turns the first one could not read",
    async () => {
      const file = path.join(root, RUNS);
      const text = await lineChat([
        "the fourth pangolin",
        () => chmodSync(file, 0o000),
        "/delete confirm",
      ]);
      expect(text).toContain("The records of its past turns could not be erased (EACCES).");
      expect(await deleteAllAgain()).toMatchObject({ ok: false, turnRecordsKept: "EACCES" });
      chmodSync(file, 0o600);
      expect(await deleteAllAgain()).toMatchObject({ ok: true, turnRecordsErased: 1 });
      expect(filesWith("pangolin")).toEqual([]);
    },
    120_000,
  );

  it("names a damaged line in the file of the deleted turns by its number", async () => {
    const file = path.join(root, RUNS);
    const text = await lineChat([
      "the ninth pangolin",
      () => writeFileSync(file, '{"goal":"the end of this pangolin is lo\n', { flag: "a" }),
      "/delete confirm",
    ]);
    expect(text).toMatch(
      /Erased 1 record of its past turns\.\s+Past turns: line 1 of \S+ is damaged, and nobody can/u,
    );
    const all = await deleteAllAgain();
    expect(all).not.toHaveProperty("turnRecordsKept");
    expect(all).toMatchObject({
      ok: true,
      trajectoryFilesFailed: [{ code: "damaged line", lines: [1] }],
    });
  }, 120_000);

  it.runIf(process.getuid?.() !== 0)(
    "says that the recorded turns are still there when their file cannot be read",
    async () => {
      const file = path.join(root, RUNS);
      const text = await lineChat([
        "the third pangolin",
        () => chmodSync(file, 0o000),
        "/delete --all confirm",
      ]);
      chmodSync(file, 0o600);
      expect(receiptOf(text)).toContain(
        "The records of their past turns could not be erased (EACCES).",
      );
      expect(filesWith("pangolin")).toEqual([RUNS]);
    },
    120_000,
  );

  it("erases the original file of an ingested document, and the preview says so", async () => {
    const document = path.join(root, "badge.pdf");
    writeFileSync(document, PDF);
    const saved = () =>
      readdirSync(path.join(workspace, ".omega", "media-vault"), { recursive: true }).filter(
        (name) => String(name).endsWith(".blob"),
      );
    const text = await lineChat([
      `/ingest ${document}`,
      () => expect(saved()).toHaveLength(1),
      "/delete --all",
      () => expect(saved(), "a preview erases nothing").toHaveLength(1),
      "/delete --all confirm",
    ]);
    expect(text).toMatch(/original file \S+\.blob would be erased/u);
    expect(receiptOf(text)).toMatch(/original file in \S+ erased/u);
    expect(saved()).toEqual([]);
  }, 120_000);

  it.runIf(process.getuid?.() !== 0)(
    "deletes nothing and says why when a saved session cannot be read",
    async () => {
      const folder = path.join(workspace, ".omega", "chat-sessions.v2", "records");
      await lineChat([TURNS[0]]);
      const [name] = readdirSync(folder) as [string];
      chmodSync(path.join(folder, name), 0o000);
      try {
        const text = await lineChat([
          "/delete --all",
          "/delete --all confirm",
          "/delete --all confirm --json",
        ]);
        expect(text).not.toContain("Deleted project history");
        expect(
          text.match(/The saved sessions could not be read, so nothing was deleted\./gu),
        ).toHaveLength(2);
        const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!)
          .delete as { ok: boolean; reason: string };
        expect(answer).toMatchObject({ ok: false, reason: "sessions_unreadable" });
        expect(await facts()).toHaveLength(1);
        expect(brainEntries()).toHaveLength(1);
      } finally {
        chmodSync(path.join(folder, name), 0o600);
      }
    },
    120_000,
  );

  it.runIf(process.getuid?.() !== 0)(
    "says so, names the file and is not ok when a copy cannot be removed",
    async () => {
      const folder = path.dirname(brainFile());
      try {
        const text = await lineChat([
          ...TURNS,
          () => chmodSync(folder, 0o500),
          "/delete --all confirm --json",
        ]);
        const answer = JSON.parse(text.split("\n").find((line) => line.startsWith('{"delete"'))!)
          .delete as { ok: boolean; memoryNotes: string[] };
        expect(answer.ok).toBe(false);
        expect(answer.memoryNotes.join()).toMatch(
          /the copy of a remembered fact in ~\/\.omega\/brain\/insights-brain\.json NOT erased/u,
        );
      } finally {
        chmodSync(folder, 0o700);
      }
    },
    120_000,
  );
});

describe("erasing one remembered fact removes its copy in the shared brain", () => {
  const command = async (args: string[]): Promise<string> => {
    let text = "";
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(workspace);
    try {
      await memoryCommand(args, {
        stdin: (async function* () {})(),
        stdout: { write: (chunk: string) => ((text += chunk), true) },
      });
    } finally {
      cwd.mockRestore();
    }
    return text;
  };

  it.each([
    ["/forget", () => lineChat(["/forget zebrafinch cage --yes"])],
    ["the forget tool", () => lineChat(["Forget it, please."])],
    [
      "omega memory delete --erase",
      async () => command(["delete", (await facts())[0]!.id, "--erase", "--store", memoryFile()]),
    ],
    [
      "omega memory erase",
      () =>
        command([
          "erase",
          "--workspace-id",
          PROJECT,
          "--store",
          memoryFile(),
          "--receipt-dir",
          path.join(root, "receipts"),
        ]),
    ],
  ])(
    "%s",
    async (_name, erase) => {
      await lineChat([TURNS[0]]);
      expect(await facts()).toHaveLength(1);
      expect(brainEntries()).toHaveLength(1);
      const text = await erase();
      expect(text).not.toContain("NOT erased");
      expect(await facts()).toEqual([]);
      expect(brainEntries()).toEqual([]);
    },
    120_000,
  );

  it.runIf(process.getuid?.() !== 0).each([
    ["/forget", () => lineChat(["/forget zebrafinch cage --yes"]), "unverified"],
    [
      "omega memory delete --erase",
      async () => command(["delete", (await facts())[0]!.id, "--erase", "--store", memoryFile()]),
      "VERIFY FAILED",
    ],
  ])(
    "%s says so and names the file when the copy stays",
    async (_name, erase, verdict) => {
      await lineChat([TURNS[0]]);
      const folder = path.dirname(brainFile());
      chmodSync(folder, 0o500);
      try {
        const text = await erase();
        expect(text).toMatch(
          /the copy of a remembered fact in ~\/\.omega\/brain\/insights-brain\.json NOT erased/u,
        );
        expect(text).toContain(verdict);
      } finally {
        chmodSync(folder, 0o700);
      }
    },
    120_000,
  );
});

describe("/forget on the text of an ingested document says that it erases facts only", () => {
  it("in line mode, and the command it names erases the document", async () => {
    const document = path.join(root, "badge.pdf");
    writeFileSync(document, PDF);
    const saved = () =>
      readdirSync(path.join(workspace, ".omega", "media-vault"), { recursive: true }).filter(
        (name) => String(name).endsWith(".blob"),
      );
    const text = await lineChat([
      `/ingest ${document}`,
      "/forget badge number",
      "/forget badge number --yes",
      "/forget badge number --json",
      "/forget walrus",
    ]);
    expect(
      text.match(
        /No remembered fact matches “badge number”, but a memory of an ingested document does\. \/forget erases remembered facts only, so nothing was erased\./gu,
      ),
    ).toHaveLength(2);
    expect(text).toContain("Nothing matching “walrus”");
    const [, id] = /• (\S+) {2}The badge number is 4417/u.exec(text)!;
    expect(text).toContain(`"documents":[{"id":"${id}"`);
    expect(text).toContain("omega memory delete <id> --erase --store .omega/chat-memory.json");
    expect(saved()).toHaveLength(1);
    let out = "";
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(workspace);
    try {
      await memoryCommand(["delete", id!, "--erase", "--store", memoryFile()], {
        stdin: (async function* () {})(),
        stdout: { write: (chunk: string) => ((out += chunk), true) },
      });
    } finally {
      cwd.mockRestore();
    }
    expect(out).toMatch(/original file in \S+ erased/u);
    expect(saved()).toEqual([]);
  }, 120_000);
});

/** Something to wait for until it is let go. */
function gate(): { readonly passed: Promise<void>; open(): void } {
  let open = () => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { passed, open };
}

/** Holds the answer of the task about the garden back until it is let go; that answer holds the fact. */
class LateModel extends RememberModel {
  readonly started = gate();
  readonly held = gate();
  private async ofTask(request: ModelRequest): Promise<ModelResponse | undefined> {
    const text = JSON.stringify(request.messages);
    if (text.includes("inspect the shed")) return { content: "The shed is dry." };
    if (!text.includes("inspect the garden")) return undefined;
    this.started.open();
    await this.held.passed;
    return { content: `Checked: the spare key hangs behind the ${NEEDLE} cage.` };
  }
  override async generate(request: ModelRequest): Promise<ModelResponse> {
    return (await this.ofTask(request)) ?? (await super.generate(request));
  }
  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.ofTask(request);
    if (response === undefined) yield* super.stream(request);
    else yield { kind: "model.stream.completed", response };
  }
}
const NOT_SAVED = "Not saved in memory: what a task found that began before /delete --all.";
const memories = async () =>
  (await new FileMemoryStore(memoryFile()).list(undefined, { allTenants: true })).map(
    ({ content }) => content,
  );

describe("a background task that ends after /delete --all confirm", () => {
  it.each(["researcher", "coder"])(
    "in line mode, of %s: nothing of it is saved, and a later task is",
    async (agent) => {
      const model = new LateModel();
      const beside: string[] = [];
      const text = await lineChat(
        [
          TURNS[0],
          `/background ${agent} inspect the garden`,
          () => model.started.passed,
          "/delete --all confirm",
          () => model.held.open(),
          `/background ${agent} inspect the shed`,
        ],
        model,
        [],
        workspace,
        beside,
      );
      expect(receiptOf(text)).toMatch(/(\d+)\/\1 memory records erased/u);
      const left = await memories();
      expect(left.filter((content) => /garden|zebrafinch/u.test(content))).toEqual([]);
      expect(left).toContain("The shed is dry.");
      expect(beside.join("").split(NOT_SAVED)).toHaveLength(2);
    },
    120_000,
  );

  it("in the full-screen terminal", async () => {
    const model = new LateModel();
    const { live, messages, turn, slash } = await fullScreen(model);
    await turn(TURNS[0]);
    await slash("/background researcher inspect the garden", /bg-1/u);
    await model.started.passed;
    await slash("/delete --all confirm", /Deleted project history/u);
    model.held.open();
    const ofTheTask = async () =>
      (await memories()).filter((content) => /garden|zebrafinch/u.test(content));
    await vi.waitFor(
      async () => expect(messages.includes(NOT_SAVED) || (await ofTheTask()).length > 0).toBe(true),
      { timeout: 30_000 },
    );
    expect(await ofTheTask()).toEqual([]);
    await turn(TURNS[1]);
    await live.shutdown?.();
    controller = undefined;
    expect(await ofTheTask()).toEqual([]);
    expect(await memories()).toContain(TURNS[1]);
    expect(messages.filter((text) => text === NOT_SAVED)).toHaveLength(1);
  }, 120_000);
});
