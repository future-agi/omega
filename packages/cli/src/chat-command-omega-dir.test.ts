import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EchoModelProvider, InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { OMEGA_DIR_GITIGNORE_CONTENT } from "./chat/omega-dir-gitignore.js";

let ws: string;
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  ws = mkdtempSync(path.join(tmpdir(), "omega-chat-omega-dir-ws-"));
  home = mkdtempSync(path.join(tmpdir(), "omega-chat-omega-dir-home-"));
  savedHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) {
    delete process.env.OMEGA_HOME;
  } else {
    process.env.OMEGA_HOME = savedHome;
  }
  rmSync(ws, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("chatCommand line mode backfills .omega/.gitignore at startup", () => {
  it("an .omega/ from an older Omega gets its self-ignoring .gitignore even when no store writes to disk", { timeout: 60_000 }, async () => {
    mkdirSync(path.join(ws, ".omega"));
    writeFileSync(path.join(ws, ".omega", "chat-memory.json"), "{}\n");
    const chunks: string[] = [];
    await chatCommand(["--json", "--session", "omega-dir"], {
      stdout: { write: (value: string) => { chunks.push(value); return true; } },
      isTty: false,
      provider: new EchoModelProvider(),
      workspace: ws,
      // In-memory stores: the only thing that can write .omega/.gitignore here is the startup hook.
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () { yield "/exit"; })()
    });
    expect(readFileSync(path.join(ws, ".omega", ".gitignore"), "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  });
});
