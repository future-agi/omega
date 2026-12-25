import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-replaced-turn-"));
  mkdirSync(path.join(root, "ws"));
  for (const name of ["HOME", "OMEGA_HOME"]) vi.stubEnv(name, path.join(root, name));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Each question writes its file once; the turn of `failing` fails right after that step. */
function setUp(failing: string) {
  const sessionStore = new InMemoryDurableRunStore();
  const written = new Set<string>();
  let lastRequest = "";
  let hasFailed = false;
  const provider = {
    id: "fixture-replaced",
    supports: ["text"],
    async generate({ messages }: ModelRequest): Promise<ModelResponse> {
      // Without the system rows: the chat's memory names the questions there, also one that was taken back.
      const talk = messages.filter(({ role }) => role === "user" || role === "assistant");
      lastRequest = JSON.stringify(talk);
      const asked = JSON.stringify(messages.filter(({ role }) => role === "user"));
      const name = /.*(write one|write two|go on)/su.exec(asked)?.[1] ?? "";
      if (messages.some(({ role }) => role === "tool")) {
        if (name !== failing || hasFailed) return { content: "done" };
        hasFailed = true;
        throw new Error("400 fixture turn failure");
      }
      if (name === "go on" || written.has(name)) return { content: "done" };
      written.add(name);
      const file = `${name.slice("write ".length)}.txt`;
      const call = { id: name, name: "file_write", arguments: { path: file, content: "text\n" } };
      return { content: "", toolCalls: [call] };
    },
  } as unknown as ModelProvider;
  const chat = async (...lines: string[]): Promise<string> => {
    let shown = "";
    const flags = ["--no-tui", "--model", "fixture-replaced", "--session", "s1"];
    const access = ["--trust-directory", "trusted", "--dangerously-allow-all-tools"];
    await chatCommand([...flags, ...access, "--max-retries", "0"], {
      stdout: { write: (chunk: string) => ((shown += chunk), true) },
      isTty: false,
      provider,
      workspace: path.join(root, "ws"),
      memory: new InMemoryMemoryStore(),
      sessionStore,
      stdin: (async function* () {
        yield* [...lines, "/exit"];
      })(),
    });
    return shown;
  };
  return { chat, lastRequest: () => lastRequest };
}

const isThere = (file: string): boolean => existsSync(path.join(root, "ws", file));

describe("/rewind behind /retry --replace of a turn that did not finish", () => {
  it.each([
    ["the first", "write one", ["write one"], []],
    ["the second", "write two", ["write one", "write two"], ["write one"]],
  ])(
    "takes the kept steps of %s turn as a turn of their own",
    async (_, failing, asked, left) => {
      const { chat, lastRequest } = setUp(failing);
      const back = "/rewind 1 --both --yes";
      const shown = await chat(...asked, "/retry --replace", back, back, "go on");
      expect(shown.match(/Rewound 1 turn\(s\)/gu), shown).toHaveLength(2);
      expect([isThere("one.txt"), isThere("two.txt")]).toEqual([left.length > 0, false]);
      expect(["write one", "write two"].filter((q) => lastRequest().includes(q))).toEqual(left);
      expect(lastRequest()).not.toContain("[STEPS ALREADY DONE]");
    },
    60_000,
  );

  it("also after the chat was closed and opened again", async () => {
    const { chat, lastRequest } = setUp("write two");
    await chat("write one", "write two", "/retry --replace");
    await chat("/rewind 1", "go on");
    expect(lastRequest()).toContain("[STEPS ALREADY DONE]");
    await chat("/rewind 1", "/rewind 1", "go on");
    expect(lastRequest()).toContain("write one");
    expect(lastRequest()).not.toContain("[STEPS ALREADY DONE]");
  }, 60_000);
});
