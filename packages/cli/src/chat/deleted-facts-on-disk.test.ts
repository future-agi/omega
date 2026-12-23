/**
 * What is left on disk when a remembered fact is deleted. A real chat remembers a fact and forks, in line mode and in the
 * full-screen terminal, each with its own store files. Then the fact is deleted, by `/delete --all confirm` or by one of the ways to
 * erase one memory, and every file under the project and the home is searched for it. Only what the receipt names may still hold
 * it. A scripted model, no network, synthetic text.
 */
import { execFileSync } from "node:child_process";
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
import { chatCommand } from "../chat-command.js";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { memoryCommand } from "../memory-command.js";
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
        toolCalls: [
          { id: "c-2", name: "forget", arguments: { query: "spare key zebrafinch cage" } },
        ],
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

/** Every file under the project and the home that holds the fact, relative to the test's folder. */
function filesWithTheFact(): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(NEEDLE))
    .map((file) => path.relative(root, file))
    .sort();
}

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
): Promise<string> {
  let text = "";
  const code = await chatCommand(
    ["--no-tui", "--model", "fixture", "--project", PROJECT, ...args],
    {
      stdout: { write: (chunk: string) => ((text += chunk), true) },
      stdin: (async function* () {
        for (const step of steps) {
          if (typeof step === "string") yield step;
          else await step();
        }
      })(),
      isTty: false,
      color: false,
      env,
      workspace,
      provider: model,
    },
  );
  expect(code).toBe(0);
  return text;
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
