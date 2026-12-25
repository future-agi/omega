import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

const given = vi.hoisted((): { plainNotes: unknown[] } => ({ plainNotes: [] }));
vi.mock("../chat/chat-autonomy-tools.js", async (original) => {
  const real = await original<typeof import("../chat/chat-autonomy-tools.js")>();
  return {
    ...real,
    createChatAutonomyTools: (options: Parameters<typeof real.createChatAutonomyTools>[0]) => {
      given.plainNotes.push(options.plainNotes);
      return real.createChatAutonomyTools(options);
    },
  };
});

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-team-notes-"));
  given.plainNotes = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const provider: ModelProvider = {
  id: "fixture-notes",
  supports: ["text"],
  generate: async () => ({ content: "Hello." }),
};

async function* lines(): AsyncGenerator<string> {
  yield "/exit";
}

it.each([
  ["a line chat at a terminal", [], true, true],
  ["a pipe", [], false, false],
  ["--json at a terminal", ["--json"], true, false],
  ["-p at a terminal", ["-p", "Say hello"], true, false],
  ["-p in a pipe", ["-p", "Say hello"], false, false],
] as const)("%s: the notes under a team's answer", async (_name, args, isTty, plain) => {
  const code = await chatCommand(["--model", provider.id, ...args], {
    stdout: { write: () => true },
    stderr: { write: () => true },
    isTty,
    color: false,
    stdin: lines(),
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1",
    },
    workspace: home,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider,
  });
  expect(code).toBe(0);
  expect(given.plainNotes).toEqual([plain]);
});
