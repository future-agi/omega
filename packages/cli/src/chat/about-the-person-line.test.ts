import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const FACTS = [
  "My landlord is Mr Okafor.",
  "My sister is called Mira.",
  "I drive a red van.",
  "I live in Bruges.",
  "I am allergic to nuts.",
  "My cat is called Pixel.",
  "I work at a bakery.",
  "My favourite tea is oolong.",
  "I play the cello.",
  "My dentist is Dr Smits.",
];

describe("a question about the person in the line chat", () => {
  it("gets every saved fact, in a later chat too and after other messages", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-about-line-"));
    roots.push(root);
    vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "fixture-about-line",
      supports: ["text"],
      generate: async (request) => {
        requests.push(request);
        return { content: "All right." };
      },
    };
    const memory = new InMemoryMemoryStore();
    const chat = async (session: string, lines: readonly string[]): Promise<void> => {
      const code = await chatCommand(["--model", "fixture", "--session", session], {
        stdout: { write: () => true },
        stderr: { write: () => true },
        isTty: false,
        provider,
        workspace: root,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        stdin: (async function* () {
          yield* [...lines, "/exit"];
        })(),
      });
      expect(code).toBe(0);
    };
    await chat(
      "one",
      FACTS.map((fact) => `/remember ${fact}`),
    );
    await chat("two", [
      "What is a heat pump?",
      "And how loud is it?",
      "What do you know about me?",
    ]);
    const text = JSON.stringify(requests.at(-1)!.messages);
    for (const fact of FACTS) expect(text).toContain(fact);
    // An ordinary question brings only those that share a word with it.
    const ordinary = JSON.stringify(requests.at(-3)!.messages);
    expect(FACTS.filter((fact) => ordinary.includes(fact)).length).toBeLessThan(FACTS.length);
  }, 60_000);
});
