/** A line-mode turn in which `forget` erased something is not saved in memory: its line and its answer often repeat what is gone. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { SESSION_DIGEST_TAG, SESSION_DIGEST_VERSION } from "@omega/memory";
import { afterEach, beforeEach, expect, it } from "vitest";
import { chatCommand } from "./chat-command.js";

const NAME = "Swiftq7w8e9";
const FACT = `The boat of the user is called ${NAME}.`;
const KEEP = "Please remember how my boat is called.";
const ASK = `Write a line about ${NAME}.`;
const FORGET = `Please forget that my boat is called ${NAME}.`;

/** Remembers the fact, erases the memories with exactly the text `erases`, and repeats the fact in its answer. */
class RepeatingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private readonly called = new Set<string>();
  /** Called once the model has `ASK`, before its answer. */
  onAsk = (): void => undefined;
  constructor(private readonly erases: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const asked = JSON.stringify(request.messages.filter((m) => m.role === "user").at(-1)?.content);
    if (asked.includes(ASK)) {
      this.onAsk();
      return { content: `Done: ${FACT}` };
    }
    const [name, input] = asked.includes(FORGET)
      ? ["forget", { query: this.erases }]
      : ["remember", { fact: FACT }];
    const done = this.called.has(name);
    if (done || !request.tools.some((tool) => tool.name === name))
      return { content: `Done: ${FACT}` };
    this.called.add(name);
    return { content: "", toolCalls: [{ id: `call-${name}`, name, arguments: input }] };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-erased-line-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The memories after a chat that saves the fact and is asked to forget `erases`, and the files that name the boat. */
async function afterForget(erases: string): Promise<{ memories: string[]; files: string[] }> {
  const memory = new InMemoryMemoryStore();
  async function* lines(): AsyncIterable<string> {
    yield* [KEEP, FORGET, "/exit"];
  }
  await chatCommand(["--no-tui", "--model", "fixture", "--session", "erased-line"], {
    stdout: { write: () => true },
    provider: new RepeatingProvider(erases),
    isTty: false,
    workspace: root,
    memory,
    sessionStore: new InMemoryDurableRunStore(),
    env: { OMEGA_HOME: path.join(root, "home") },
    stdin: lines(),
  });
  return {
    memories: (await memory.list()).map((record) => record.content),
    files: readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => readFileSync(file).includes(NAME))
      .map((file) => path.basename(file)),
  };
}

it("saves neither the line nor the answer of a turn that erased a memory", async () => {
  const { memories, files } = await afterForget(FACT);
  expect(memories).toContain(KEEP); // the turn before is saved as always
  expect(memories).not.toContain(FACT);
  expect(memories.filter((text) => text.includes(FORGET))).toEqual([]);
  expect(files).not.toContain("trajectories.jsonl");
});

it("saves a turn as always in which forget erased nothing", async () => {
  const { memories } = await afterForget("The cat of the user is called Tom.");
  expect(memories).toContain(FACT);
  expect(memories).toContain(FORGET);
});

it.each([
  ["", []],
  [", also not of a line that was typed before it and still waits", [`Is it right? ${FACT}`]],
])(
  "leaves nothing of a turn in memory when /forget is typed while its answer is on its way%s",
  async (_, waiting) => {
    const memory = new InMemoryMemoryStore();
    const provider = new RepeatingProvider(FACT);
    let type: ((line: string) => void) | undefined;
    let typed = 0;
    provider.onAsk = () => {
      typed += type === undefined ? 0 : 1;
      for (const line of waiting) type?.(line);
      type?.(`/forget ${NAME} --yes`);
    };
    async function* lines(): AsyncIterable<string> {
      yield* [KEEP, ASK, ...waiting, "/exit"];
    }
    await chatCommand(["--no-tui", "--model", "fixture", "--session", "typed-meanwhile"], {
      stdout: { write: () => true },
      provider,
      isTty: false,
      workspace: root,
      memory,
      sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: path.join(root, "home") },
      stdin: lines(),
      onActiveTurnLine: (handler) => {
        type = handler;
        return () => {
          type = undefined;
        };
      },
    });
    expect(typed).toBe(1);
    const notes = (await memory.list()).map((record) => record.content);
    expect(notes).toContain(KEEP);
    expect(notes.filter((text) => text.includes(NAME))).toEqual([]);
  },
);

it.each([`/forget ${NAME} --yes`, FORGET])(
  "ends an erase that also changes a digest of an earlier session: %s",
  async (forget) => {
    const memory = new InMemoryMemoryStore();
    const lunch = "Lunch is at noon.";
    async function* lines(): AsyncIterable<string> {
      yield KEEP;
      const fact = (await memory.list()).find(({ content }) => content === FACT)!;
      const { id: sourceId, content: text, ...rest } = fact;
      const sentences = [
        { text, sourceId },
        { text: lunch, sourceId: "another" },
      ];
      await memory.put({
        ...{ ...rest, scope: "session", sessionId: "earlier", kind: "episodic" },
        ...{ content: `${text}\n${lunch}`, tags: [SESSION_DIGEST_TAG] },
        metadata: {
          sessionDigest: {
            ...{ version: SESSION_DIGEST_VERSION, sessionId: "earlier", turnCount: 2, sentences },
          },
        },
      });
      yield* [forget, "Thank you, that is all.", "/exit"];
    }
    await chatCommand(["--no-tui", "--model", "fixture", "--session", "digest"], {
      stdout: { write: () => true },
      provider: new RepeatingProvider(FACT),
      isTty: false,
      workspace: root,
      memory,
      sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: path.join(root, "home") },
      stdin: lines(),
    });
    const left = (await memory.list()).map(({ content }) => content);
    expect(left).toContain(lunch);
    expect(left).not.toContain(FACT);
    expect(left).toContain("Thank you, that is all."); // later turns are saved as always
  },
  30_000,
);
