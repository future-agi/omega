import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import type { ChatCommandIo } from "../chat/types.js";

const opened = vi.hoisted(() => [] as { args: readonly string[]; firstMessage?: string }[]);
vi.mock("../chat/tui/entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat/tui/entry.js")>()),
  runChatTui: async (args: readonly string[], io: ChatCommandIo) => {
    opened.push({
      args,
      ...(io.firstMessage === undefined ? {} : { firstMessage: io.firstMessage }),
    });
    return 0;
  },
}));

const { chatCommand } = await import("../chat-command.js");
const { prepareChatTuiLaunch } = await import("../chat/tui/entry.js");

const scratch = mkdtempSync(path.join(tmpdir(), "omega-tui-prompt-"));
// The full screen opens only where standard input of the process is a terminal, whatever the io of a test says.
const stdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
beforeEach(() => {
  opened.splice(0);
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
});
afterAll(() => {
  if (stdinIsTty === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
  else Object.defineProperty(process.stdin, "isTTY", stdinIsTty);
  rmSync(scratch, { recursive: true, force: true });
});

function home() {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const workspace = path.join(root, "work");
  mkdirSync(workspace);
  const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega"), PATH: process.env.PATH };
  return { workspace, env };
}

async function chat(args: readonly string[], where = home()): Promise<string> {
  let out = "";
  await chatCommand(["--backend", "echo", "--no-onboarding", "--no-learning", ...args], {
    ...where,
    isTty: true,
    stdinIsTty: true,
    color: false,
    memory: new InMemoryMemoryStore(),
    stdin: (async function* () {
      yield "typed after it\n";
    })(),
    stdout: { write: (text: string) => ((out += text), true) },
    stderr: { write: () => true },
  });
  return out;
}

describe('omega chat --tui "<prompt>"', () => {
  it("opens the full screen and hands it the prompt", async () => {
    await chat(["--tui", "hello from the argument"]);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.firstMessage).toBe("hello from the argument");
    expect(opened[0]!.args).not.toContain("hello from the argument");
    await chat(["--tui", "--", "--starts with a dash"]);
    expect(opened[1]!.firstMessage).toBe("--starts with a dash");
  });

  it("the full screen sends it as the first message", async () => {
    const launch = async (firstMessage?: string) => {
      const { workspace, env } = home();
      const prepared = await prepareChatTuiLaunch(
        ["--backend", "echo", "--workspace", workspace],
        { env, workspace, ...(firstMessage === undefined ? {} : { firstMessage }) },
        { skipOsc11Probe: true },
      );
      prepared.disposeRejectionHandler();
      return prepared.appProps.initialSubmits;
    };
    expect(await launch("hello")).toEqual([{ text: "hello" }]);
    expect(await launch()).toBeUndefined();
  });

  it("a prompt without --tui is still answered in the shell", async () => {
    expect(await chat(["hello one"])).toContain("hello one");
    expect(opened).toEqual([]);
  });

  it("a prompt with --attach is answered in the shell, also with --tui", async () => {
    const where = home();
    writeFileSync(path.join(where.workspace, "notes.txt"), "KESTREL");
    const out = await chat(["--tui", "--attach", "notes.txt", "what is in it"], where);
    expect(opened).toEqual([]);
    expect(out).toContain("what is in it");
    expect(out).not.toContain("typed after it"); // one question, and the command ends
  });
});
