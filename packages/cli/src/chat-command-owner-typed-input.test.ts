// `omega chat` is an interactive owner surface. A turn whose model input is the line the owner typed runs with
// the run option `inputAuthoredByOwner: true`; a turn whose input the chat augmented (an `@file` mention) runs without it.
// Synthetic data only.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  OmegaRuntime,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "./chat-command.js";

class ReplyProvider implements ModelProvider {
  readonly id = "fixture-owner-typed";
  readonly supports = ["text"] as const;
  constructor(private readonly reply = "ok") {}
  async generate(): Promise<ModelResponse> {
    return { content: this.reply };
  }
  readonly requests: ModelRequest[] = [];
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    yield { kind: "model.stream.delta", content: this.reply };
    yield {
      kind: "model.stream.completed",
      response: { content: this.reply, usage: { inputTokens: 3, outputTokens: 1 } },
    };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

describe("omega chat marks an owner-typed turn", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-owner-typed-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true });
  });

  it("brings back nothing with the answer of a later turn, until the person says it again", async () => {
    const lines = [
      "/remember My boat is called Zephyr",
      "/forget Zephyr --yes",
      "Please write one line for the log book.",
    ];
    const provider = (): ReplyProvider => new ReplyProvider("Zephyr sails at noon.");
    const memory = new InMemoryMemoryStore();
    expect(await runsFor(lines, memory, provider())).toHaveLength(1);
    expect(JSON.stringify(await memory.list())).not.toContain("Zephyr");
    expect(JSON.stringify(await memory.list())).toContain(lines[2]);
    vi.restoreAllMocks();
    const again = new InMemoryMemoryStore();
    await runsFor([...lines, "Please write that Zephyr is my boat."], again, provider());
    expect(JSON.stringify(await again.list())).toContain("Zephyr sails at noon.");
  });

  it("saves what the person ingests, imports and remembers, right after /forget and later", async () => {
    const file = (name: string, text: string): string => {
      writeFileSync(path.join(workspace, name), text);
      return `/ingest ${path.join(workspace, name)}`;
    };
    const claude = path.join(".claude", "projects", workspace.replaceAll(path.sep, "-"), "memory");
    mkdirSync(path.join(workspace, claude), { recursive: true });
    file(path.join(claude, "memory.md"), "- The mast of Zephyr is new.\n");
    const memory = new InMemoryMemoryStore();
    await runsFor(
      [
        "/remember My boat is called Zephyr",
        "/forget Zephyr --yes",
        file("harbour.txt", "The harbour opens at six."),
        file("paint.txt", "Paint Zephyr in spring."),
        "/import claude memory",
        "Please write one line for the log book.",
        file("ropes.txt", "Zephyr needs new ropes."),
        "/remember The sister of Zephyr is Mistral",
      ],
      memory,
      new ReplyProvider("Zephyr sails at noon."),
    );
    const saved = JSON.stringify(await memory.list());
    for (const text of [
      ...["The harbour opens at six.", "Paint Zephyr in spring.", "The mast of Zephyr is new."],
      ...["Zephyr needs new ropes.", "The sister of Zephyr is Mistral"],
    ])
      expect(saved).toContain(text);
    expect(saved).not.toContain("Zephyr sails at noon."); // the chat's own note
  });

  /** The input text and `inputAuthoredByOwner` of each model-turn run the chat starts for `lines`. */
  async function runsFor(
    lines: readonly string[],
    memory = new InMemoryMemoryStore(),
    provider = new ReplyProvider(),
  ): Promise<{ input: unknown; ownerTyped: unknown }[]> {
    const seen: { input: unknown; ownerTyped: unknown }[] = [];
    const original = OmegaRuntime.prototype.run;
    vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (
      this: OmegaRuntime,
      agent,
      input,
      options,
    ) {
      if (typeof input?.input === "string" && lines.includes(input.input.split("\n")[0] ?? "")) {
        seen.push({
          input: input.input,
          ownerTyped: (options as Record<string, unknown> | undefined)?.inputAuthoredByOwner,
        });
      }
      return original.call(this, agent, input, options);
    });
    await chatCommand(
      ["--no-tui", "--model", "fixture-owner-typed", "--session", "owner-typed-k"],
      {
        stdout: {
          write() {
            return true;
          },
        },
        provider,
        isTty: false,
        workspace,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        env: { OMEGA_HOME: workspace, HOME: workspace },
        stdin: scripted([...lines, "/exit"]),
      },
    );
    return seen;
  }

  it("RED-1368-C1: a typed line runs with inputAuthoredByOwner: true", async () => {
    const runs = await runsFor(["From now on, reply in French."]);
    expect(runs).toEqual([{ input: "From now on, reply in French.", ownerTyped: true }]);
  });

  it("GUARD-1368-C2: a line the chat augments with file content runs without the flag", async () => {
    writeFileSync(path.join(workspace, "notes.txt"), "Kitchen scale readings in grams.\n");
    const line = "Summarise @notes.txt please.";
    const runs = await runsFor([line]);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.input).not.toBe(line);
    expect(runs[0]!.ownerTyped).toBeUndefined();
  });

  it("keeps only the typed line in the notes of the turn", async () => {
    writeFileSync(path.join(workspace, "notes.txt"), "Kitchen scale readings in grams.\n");
    const line = "Summarise @notes.txt please.";
    const memory = new InMemoryMemoryStore();
    const [run] = await runsFor([line], memory);
    expect(run!.input).toContain("Kitchen scale");
    const notes = (await memory.list()).map((record) => record.content);
    expect(notes).toContain(line);
    expect(notes.filter((text) => text.includes("Kitchen scale"))).toEqual([]);
  });

  it("keeps the goal of /plan in the notes, not the prompt that Omega makes from it", async () => {
    const memory = new InMemoryMemoryStore();
    await runsFor(["/plan paint the boat"], memory);
    const notes = (await memory.list()).map((record) => record.content);
    expect(notes.filter((text) => text.includes("paint the boat"))).toEqual(["paint the boat"]);
  });

  it.each([
    ["a typed line", ["Write a line."], "Write a line."],
    ["a command that sends a prompt", ["/review"], "Review the current working tree"],
    ["/retry", ["Write a line.", "/retry"], "Write a line."],
  ])(
    "keeps the text that is sent as the goal from the first request on, for %s",
    async (_, lines, expected) => {
      const provider = new ReplyProvider();
      await runsFor([...lines, "Please make it shorter."], new InMemoryMemoryStore(), provider);
      const goals = provider.requests.map((request) =>
        request.messages
          .map((message) => String(message.content))
          .filter((text) => text.startsWith("[ANCHOR:GOAL]")),
      );
      expect(goals.length).toBeGreaterThan(lines.length);
      for (const goal of goals) {
        expect(goal).toEqual(goals[0]);
        expect(goal[0]).toContain(`[ANCHOR:GOAL] ${expected}`);
      }
    },
  );
});
