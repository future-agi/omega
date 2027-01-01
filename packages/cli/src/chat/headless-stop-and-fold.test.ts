import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

let workspace: string;
let errors: string;
beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), "omega-headless-stop-"));
  errors = "";
  vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    errors += String(text);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(workspace, { recursive: true, force: true });
});

async function* lines(texts: readonly string[]) {
  for (const text of texts) yield `${text}\n`;
}

/** A chat with `provider` that is asked `texts`. */
async function chat(
  provider: ModelProvider,
  args: readonly string[],
  texts: readonly string[],
  more: object = {},
): Promise<string> {
  let out = "";
  await chatCommand(["--model", "fixture", "--session", "s", ...args], {
    stdout: { write: (text: string) => ((out += text), true) },
    isTty: false,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: lines([...texts, "/exit"]),
    ...more,
  } as never);
  return out;
}
const said = (request: ModelRequest): string => JSON.stringify(request.messages);

describe("a chat that got too long for the model", () => {
  const refusal = 'Model provider fixture failed: 400 {"error":{"code":"context_length_exceeded"}}';
  /** Refuses each request with more than `limit` characters, without a number. */
  function smallModel(limit: number) {
    const sent: { length: number; refused: boolean; messages: readonly Message[] }[] = [];
    const provider = {
      id: "fixture",
      supports: ["text"],
      generate: async (request: ModelRequest) => {
        const length = said({
          ...request,
          messages: request.messages.filter((message) => message.role !== "system"),
        }).length;
        sent.push({ length, refused: length > limit, messages: request.messages });
        if (length > limit) throw Object.assign(new Error(refusal), { status: 400 });
        return { content: "z".repeat(6_000) };
      },
    } as unknown as ModelProvider;
    return { sent, provider };
  }

  it("is sent once more with a shorter history, and the answer comes", async () => {
    const { sent, provider } = smallModel(22_000);
    const out = await chat(
      provider,
      ["--json"],
      ["first question", "second", "third", "fourth", "fifth"],
    );
    const records = out
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { error?: string; content?: string });
    const turns = records.filter((record) => "content" in record || "error" in record);
    expect(turns.map((record) => record.error)).toEqual(turns.map(() => undefined));
    const refused = sent.findIndex((request) => request.refused);
    expect(refused).toBeGreaterThan(0);
    expect(sent[refused + 1]!.refused).toBe(false);
    expect(JSON.stringify(sent[refused + 1]!.messages)).toContain("first question");
    expect(errors).toContain("sent this message again with the earlier part shortened");
  }, 60_000);

  it("fails as before when the shorter one is refused too: two requests, not more", async () => {
    const { sent, provider } = smallModel(10);
    const out = await chat(provider, ["--json"], ["q".repeat(100)]);
    expect(out).toContain("is too large");
    expect(sent.length).toBeLessThanOrEqual(2);
  }, 60_000);
});

describe("a turn that is stopped", () => {
  /** Runs a command, says something, and then waits until it is stopped. */
  function worker(onWait: () => void): ModelProvider {
    let asked = 0;
    return {
      id: "fixture",
      supports: ["text"],
      generate: async (request: ModelRequest) => {
        asked += 1;
        if (asked === 1)
          return {
            content: "I write it down.",
            toolCalls: [
              { id: "w1", name: "file_write", arguments: { path: "note.txt", content: "x" } },
            ],
          };
        onWait();
        return await new Promise((_, reject) =>
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      },
    } as unknown as ModelProvider;
  }

  it("says in its record what it had done, and keeps its results", async () => {
    let stop = () => {};
    const out = await chat(
      worker(() => stop()),
      ["--json", "--full-access", "--trust-directory", "trusted"],
      ["write it"],
      {
        onTurnStart: (_turn: number, abort: () => void) => {
          stop = abort;
        },
      },
    );
    const record = JSON.parse(out.split("\n").find((line) => line.includes('"interrupted":true'))!);
    expect(record).toMatchObject({
      interrupted: true,
      stopReason: "interrupted",
      stoppedTurn: {
        by: "user",
        filesChanged: ["note.txt"],
        lastCommands: [],
        lastText: "I write it down.",
      },
    });
    expect(record.toolResults).toHaveLength(1);
  }, 60_000);

  it("names the time limit as what stopped it, also without --json", async () => {
    const json = await chat(
      worker(() => {}),
      ["--json", "--full-access", "--trust-directory", "trusted", "--timeout", "6s"],
      ["write it"],
    );
    expect(
      JSON.parse(json.split("\n").find((line) => line.includes('"interrupted":true'))!).stoppedTurn,
    ).toMatchObject({ by: "timeout", filesChanged: ["note.txt"] });
    errors = "";
    await chat(
      worker(() => {}),
      ["--full-access", "--trust-directory", "trusted", "--timeout", "6s"],
      ["write it"],
    );
    expect(errors).toContain("Files changed: note.txt");
    expect(errors).toContain("Last words of the model: I write it down.");
  }, 60_000);
});
