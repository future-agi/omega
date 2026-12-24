// A chat works in the person's own folder. Its answer check may refuse an answer or be unable to run; either way the
// files stay as the turn and the person left them, and the line chat keeps no copies of them in the temporary folder.
// A scripted provider, a temp workspace and an in-memory session store; no network.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const REFUSED = "VERDICT: WRONG\nFLAW: the total is still wrong";
const RATE_LIMITED = new Error("429 Too Many Requests");
// The chat's own helpers call the same provider; their requests are not the agent's turn.
const HELPERS: ReadonlySet<string> = new Set([
  "chat-metacognition-monitor",
  "chat-forage-relevance",
  "chat-forge-codegen",
]);

/** Writes price.js once in each round of work, then answers. `onSecondRound` runs just before the second round's edit. */
class TwoRoundProvider implements ModelProvider {
  readonly id = "fixture-project-files";
  readonly supports = ["text"] as const;
  rounds = 0;
  checks = 0;
  constructor(
    private readonly verdicts: readonly (string | Error)[],
    private readonly onRequest: () => void,
    private readonly onSecondRound: () => void,
  ) {}
  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === "chat-model-skeptic-verifier") {
      const verdict = this.verdicts[Math.min(this.checks, this.verdicts.length - 1)]!;
      this.checks += 1;
      if (verdict instanceof Error) throw verdict;
      return { content: verdict };
    }
    if (HELPERS.has(request.agent.id)) return { content: "ok" };
    this.onRequest();
    // The chat may add its own system context after the tool result.
    if (request.messages.filter((message) => message.role !== "system").at(-1)?.role === "tool")
      return { content: "Fixed price.js." };
    this.rounds += 1;
    if (this.rounds === 2) this.onSecondRound();
    return {
      content: "",
      toolCalls: [
        {
          id: `write-${this.rounds}`,
          name: "file_write",
          arguments: { path: "price.js", content: `round ${this.rounds}\n` },
        },
      ],
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function chatAtTerminal(
  surface: "line chat" | "-p",
  verdicts: readonly (string | Error)[],
  flags: readonly string[] = [],
) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-project-files-"));
  dirs.push(root);
  const [home, workspace, temporary] = ["home", "project", "tmp"].map((name) =>
    path.join(root, name),
  ) as [string, string, string];
  for (const dir of [home, workspace, temporary]) mkdirSync(dir);
  for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, temporary);
  writeFileSync(path.join(workspace, "price.js"), "original\n");
  writeFileSync(path.join(workspace, "notes.md"), "# Notes\n");
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env,
  });
  const copies = new Set<string>();
  const provider = new TwoRoundProvider(
    verdicts,
    () => {
      for (const name of readdirSync(temporary))
        if (name.startsWith("omega-txn-")) copies.add(name);
    },
    () => {
      writeFileSync(path.join(workspace, "notes.md"), "# Notes\ncall Ana\n");
      writeFileSync(path.join(workspace, "todo.md"), "buy milk\n");
    },
  );
  const prompt = "Fix the total in price.js";
  let text = "";
  const code = await chatCommand(
    [
      "--model",
      provider.id,
      "--session",
      "project-files",
      ...flags,
      ...(surface === "-p" ? ["-p", prompt] : []),
    ],
    {
      stdout: { write: (value: string) => ((text += value), true) },
      isTty: true,
      env,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      sleep: async () => {},
      confirm: async () => true,
      ...(surface === "line chat"
        ? {
            stdin: (async function* () {
              yield prompt;
              yield "/tools";
              yield "/exit";
            })(),
          }
        : {}),
    },
  );
  const read = (name: string): string | undefined => {
    const file = path.join(workspace, name);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  };
  return {
    code,
    text,
    provider,
    copies: [...copies],
    files: { price: read("price.js"), notes: read("notes.md"), todo: read("todo.md") },
  };
}

describe("omega chat at a terminal leaves the project's files alone after its answer check", () => {
  for (const surface of ["line chat", "-p"] as const) {
    it.each([
      { name: "refuses twice", verdicts: [REFUSED, REFUSED] },
      { name: "refuses, then cannot run", verdicts: [REFUSED, RATE_LIMITED] },
    ])(`${surface}: the check $name`, async ({ verdicts }) => {
      const run = await chatAtTerminal(surface, verdicts);
      expect(run.code).toBe(0);
      expect(run.provider.checks).toBeGreaterThanOrEqual(2);
      expect(run.provider.rounds).toBeGreaterThanOrEqual(2);
      expect(run.files).toEqual({
        price: `round ${run.provider.rounds}\n`,
        notes: "# Notes\ncall Ana\n",
        todo: "buy milk\n",
      });
    });

    it(`${surface}: a check that is rate limited asks for no second round, and the turn's edit stays`, async () => {
      // With -p, one more reminder asks for a check of a changed file; it is off here, so only the answer check could ask for a round.
      const run = await chatAtTerminal(
        surface,
        [RATE_LIMITED],
        surface === "-p" ? ["--verify-gate", "off"] : [],
      );
      expect(run.code).toBe(0);
      expect(run.provider.checks).toBe(1);
      expect(run.provider.rounds).toBe(1);
      expect(run.files).toEqual({ price: "round 1\n", notes: "# Notes\n", todo: undefined });
    });
  }

  it("the line chat makes no copies of the project and has no tool that puts the whole folder back", async () => {
    const run = await chatAtTerminal("line chat", [REFUSED, REFUSED]);
    expect(run.provider.rounds).toBeGreaterThanOrEqual(2);
    expect(run.copies).toEqual([]);
    expect(run.text).toContain("file_write");
    expect(run.text).not.toContain("workspace_snapshot");
  });
});
