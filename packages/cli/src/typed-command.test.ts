import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runMain } from "./cli-main.js";
import { registeredCommands } from "./cli-registered-commands.js";
import { publicHelpFamilies, unknownCommandHint } from "./help-public.js";
import {
  asChat,
  asksInsteadOfRunning,
  COMMAND_ALIASES,
  commandAsTyped,
  typedWordHint,
  WORD_HINTS,
} from "./typed-command.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-typed-command-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const read = (...args: string[]): string[] => commandAsTyped(args, publicHelpFamilies(), {});

/** `omega <args>` through the bin's entry: what it printed, and the error it ended with. */
async function run(
  ...args: string[]
): Promise<{ readonly stdout: string; readonly error: string | undefined }> {
  let stdout = "";
  const write = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    });
  const exitCode = process.exitCode;
  try {
    await runMain(args);
    return { stdout, error: undefined };
  } catch (error) {
    return { stdout, error: error instanceof Error ? error.message : String(error) };
  } finally {
    process.exitCode = exitCode;
    write.mockRestore();
  }
}

describe("other spellings of a version or help request", () => {
  it.each([
    "--v",
    "-V",
    "--ver",
    "ver",
    "-version",
    "Version",
    "\u2014version",
    "\u2013version",
    "\u2013-version",
  ])("omega %s is omega --version", (word) => {
    expect(read(word)).toEqual(["--version"]);
  });

  it.each(["-help", "--h", "-H", "--Help", "Help", "-?", "?", "/?", "/help", "\u2014help"])(
    "omega %s is omega --help",
    (word) => {
      expect(read(word)).toEqual(["--help"]);
    },
  );

  it("omega help <command> is that command's page, and omega help me the short help", () => {
    expect(read("help", "me")).toEqual(["--help"]);
    expect(read("help", "chat")).toEqual(["chat", "--help"]);
    expect(read("help", "providers")).toEqual(["providers", "--help"]);
    expect(read("help", "release", "create")).toEqual(["release", "create", "--help"]);
    for (const args of [
      ["help", "--all"],
      ["help", "all"],
      ["help", "society"],
      ["help", "nope"],
      ["help", "chat", "--all"],
    ])
      expect(read(...args)).toEqual(args);
  });

  it("answers -h and --version for every command main() runs, and names no other", () => {
    const families = publicHelpFamilies();
    const commands = registeredCommands();
    expect(
      commands.filter(
        (command) => !families.includes(command) && !COMMAND_ALIASES.includes(command),
      ),
    ).toEqual([]);
    expect(
      COMMAND_ALIASES.filter((alias) => !commands.includes(alias) || families.includes(alias)),
    ).toEqual([]);
    for (const command of commands) {
      expect(read(command, "-h")).toEqual([command, "--help"]);
      expect(read(command, "--version")).toEqual(["--version"]);
      expect(asksInsteadOfRunning([command, "--version"])).toBe(true);
    }
  });

  it("omega <command> help asks a command that would run anyway for its page: omega logout help must not sign out", () => {
    for (const command of ["logout", "setup", "login", "doctor", "worker"])
      expect(read(command, "help")).toEqual([command, "--help"]);
  });

  it("changes nothing else a person or a script types", () => {
    for (const args of [
      [],
      ["chat"],
      ["chat", "-v"],
      ["chat", "help"],
      ["chat", "--version", "now"],
      ["run", "help"],
      ["validate", "help"],
      ["prompt", "get", "-h"],
      ["chat", "?"],
      ["prompt", "get", "p", "--version", "2"],
      ["nope", "--version"],
      ["nope", "-h"],
      ["--", "--v"],
      ["init", "--name", "-h"],
    ])
      expect(read(...args)).toEqual(args);
  });

  it("omega prompt -h prints the page omega prompt --help prints", async () => {
    const long = await run("prompt", "--help");
    expect(long.stdout).toContain("omega prompt");
    expect(await run("prompt", "-h")).toEqual(long);
  });
});

describe("the next step after an unknown command", () => {
  it.each([
    [["start"], "To start chatting, type: omega chat"],
    [["ask", "what is 2+2"], 'To ask a question, type: omega chat "your question"'],
    [["what is 2+2"], 'To ask a question, type: omega chat "your question"'],
    [["please", "fix", "my", "code"], 'To ask a question, type: omega chat "your question"'],
    [["configure"], "To connect a model, type: omega setup"],
    [["api-key"], "To save an API key, type: omega setup"],
    [["--api-key"], "To save an API key, type: omega setup"],
    [["gemini"], "To connect google, type: omega login google"],
    [["ollama"], "To chat with ollama, type: omega chat --backend ollama"],
    [["gpt-4o-mini"], "To chat with that model, type: omega chat --model openai:gpt-4o-mini"],
    [
      ["--model", "x"],
      "A flag comes after a command, for example: omega chat --model openai:gpt-6-luna",
    ],
    [["--yolo"], "A flag comes after a command. To start chatting, type: omega chat"],
    [["/model"], "/model is typed inside a chat. To start one, type: omega chat"],
    [["/setup"], "Here it has no slash, type: omega setup"],
    [["cost"], "Inside a chat this is /cost. To start one, type: omega chat"],
    [["quit"], "There is no chat to leave in this window. To start one, type: omega chat"],
    [["--resume"], "To continue your last chat, type: omega chat --continue"],
    [["omega", "chat"], "Type omega once, for example: omega chat"],
    [["."], "To chat in this folder, type: omega chat"],
    [[".."], "To chat in that folder, type: omega chat --workspace .."],
    [["my.agent.json"], "To run an agent file, type: omega run --spec my.agent.json"],
    [
      ["C:\\my files\\agent.json"],
      'To run an agent file, type: omega run --spec "C:\\my files\\agent.json"',
    ],
  ])("omega %j", (args, hint) => {
    expect(unknownCommandHint(args[0] ?? "", args.slice(1))).toBe(hint);
  });

  it("every command a next step names is one main() runs", () => {
    const commands = new Set([...registeredCommands(), "help"]);
    for (const hint of WORD_HINTS.values()) {
      const named = [...hint.matchAll(/(?:type|see|example): omega ([a-z-]+)/gu)].map(
        (match) => match[1] ?? "",
      );
      if (!hint.includes("npm uninstall")) expect(named, hint).toHaveLength(1);
      for (const command of named) expect(commands.has(command), hint).toBe(true);
    }
    // A word with a next step must not be a command: it would never be reached.
    expect([...WORD_HINTS.keys()].filter((word) => commands.has(word))).toEqual([]);
  });

  it("a mistyped name still gets the nearest command, and no far-fetched one", () => {
    expect(unknownCommandHint("caht")).toMatch(/^Did you mean omega chat\? /u);
    expect(unknownCommandHint("setup/model")).toMatch(/^Did you mean omega setup\? /u);
    for (const word of ["ls", "clean", "--"])
      expect(unknownCommandHint(word)).toBe(
        "Run omega --help for the common commands, or omega help --all for every command.",
      );
  });

  it("reads a slash word as Git Bash hands it to a Windows program", () => {
    const inGitBash = { MSYSTEM: "MINGW64" };
    expect(typedWordHint("C:/Program Files/Git/model", [], () => undefined, inGitBash)).toBe(
      "/model is typed inside a chat. To start one, type: omega chat",
    );
    expect(commandAsTyped(["C:/Program Files/Git/help"], [], inGitBash)).toEqual(["--help"]);
    expect(commandAsTyped(["C:/Program Files/Git/help"], [], {})).toEqual([
      "C:/Program Files/Git/help",
    ]);
  });

  it("the first line and the failure stay, with and without a help flag", async () => {
    expect(await run("start")).toEqual({
      stdout: "",
      error: "Unknown command: start. To start chatting, type: omega chat",
    });
    expect((await run("Chat", "--help")).error).toMatch(
      /^Unknown command: Chat\. Did you mean omega chat\? /u,
    );
  });

  it("never repeats a key that was typed as a command", async () => {
    const key = ["sk", "live", "Zq8vT2mN4xR7bL1c"].join("-");
    for (const args of [[key], ["key", key]]) {
      const { error } = await run(...args);
      expect(error).toContain("To save an API key, type: omega setup");
      expect(error).not.toContain(key);
    }
  });
});

describe("where the word chat may be left out", () => {
  const terminal = { atTerminal: true, env: {} };
  const pipe = { atTerminal: false, env: {} };
  const ci = { atTerminal: true, env: { CI: "true" } };

  it("omega alone opens the chat for a person at a terminal, and only there", () => {
    expect(asChat([], terminal)).toEqual(["chat"]);
    expect(asChat([], { atTerminal: true, env: { CI: "0" } })).toEqual(["chat"]);
    expect(asChat([], pipe)).toBeUndefined();
    expect(asChat([], ci)).toBeUndefined();
  });

  it("a question in one argument opens the chat and is sent, at a terminal", () => {
    expect(asChat(["fix the failing test"], terminal)).toEqual(["chat", "--tui", "fix the failing test"]);
    expect(asChat(["fix the failing test"], pipe)).toBeUndefined();
    expect(asChat(["fix the failing test"], ci)).toBeUndefined();
  });

  it("a word that is no command stays an error, and so do a folder, an agent file and a key", () => {
    const folder = path.join(mkdtempSync(path.join(scratch, "a ")), "");
    for (const typed of [["chatt"], ["setup"], ["fix", "the", "test"], ["chat", "hello there"], [folder], ["my agent.json"], ["sk-made up"], ["--unknown flag"], ["  "], ["!touch made here"], ["/clear all"], [" !ls -la"]])
      expect(asChat(typed, terminal), typed.join(" ")).toBeUndefined();
  });

  it("the name of a folder or a file that is here never goes to a model, and the hint says what to type", () => {
    const here = process.cwd();
    const place = mkdtempSync(path.join(scratch, "here-"));
    mkdirSync(path.join(place, "My Project"));
    writeFileSync(path.join(place, "my notes.txt"), "made up");
    process.chdir(place);
    try {
      expect(asChat(["My Project"], terminal)).toBeUndefined();
      expect(asChat(["my notes.txt"], terminal)).toBeUndefined();
      expect(asChat(["what is in my notes.txt"], terminal)).toEqual(["chat", "--tui", "what is in my notes.txt"]);
      expect(typedWordHint("My Project", [], () => undefined, {})).toBe('To chat in that folder, type: omega chat --workspace "My Project"');
      expect(typedWordHint("my notes.txt", [], () => undefined, {})).toBe('A file here has that name. To ask a question, type: omega chat "your question"');
    } finally {
      process.chdir(here);
    }
  });

  it.runIf(process.platform !== "win32")("a name with a quote or another sign in it is a name too", () => {
    const here = process.cwd();
    const place = mkdtempSync(path.join(scratch, "signs-"));
    const files = ["John's notes.txt", "Q&A list.md", "50% off.txt", 'the "new" plan.md', "a $5 idea.txt", "one | two.txt", "x < y > z.txt", "up ^ down.txt", "a ` tick.txt"];
    const folders = ["Anna's project", "R&D plans"];
    for (const name of files) writeFileSync(path.join(place, name), "made up");
    for (const name of folders) mkdirSync(path.join(place, name));
    process.chdir(place);
    try {
      for (const name of files) {
        expect(asChat([name], terminal), name).toBeUndefined();
        expect(typedWordHint(name, [], () => undefined, {}), name).toMatch(/^A file here has that name\. /u);
      }
      for (const name of folders) {
        expect(asChat([name], terminal), name).toBeUndefined();
        expect(typedWordHint(name, [], () => undefined, {}), name).toMatch(/^A folder here has that name\. /u);
      }
      expect(asChat(["what is in John's notes.txt"], terminal)).toEqual(["chat", "--tui", "what is in John's notes.txt"]);
    } finally {
      process.chdir(here);
    }
  });

  it("a text with a key in it never goes to a model, wherever the key stands", () => {
    const body = "Q7mZp2Rk9Vt4Xw8Lb3Nd6Hs1"; // made up
    for (const typed of [
      `my key is sk-ant-api03-${body}`,
      `use sk-proj-${body}`,
      `export ANTHROPIC_API_KEY=sk-ant-${body}`,
      "set MY_SECRET=correcthorse please",
      `Authorization: Bearer sk-ant-${body}`,
      `Authorization: Bearer ${body}`,
      `ghp_${body} x`,
      "AKIA2E0A8F3B7C5D9E1F secret",
      `is "gsk_${body}" right`,
      `key:AIza${body} please`,
      `${body} is my key`,
      `my key is 4${body}`,
    ]) {
      expect(asChat([typed], terminal), typed).toBeUndefined();
      expect(typedWordHint(typed, [], () => undefined, {}), typed).toBe("To save an API key, type: omega setup");
    }
    for (const typed of [
      "how do I use hf_hub_download in python",
      "what does sk-learn do",
      "what is a Bearer token",
      "why is OPENAI_API_KEY not read",
      "what changed in 589dbf07b6de535be0bbb7286b67fd2322346030",
      "fix src/components/UserProfileCard2Container.tsx",
      "compare gpt-6.3-astra and claude-opus-5-6",
      "why did request 0b1f6a52-3c1d-4e8a-9f27-5d2c1b7a9e44 fail",
    ])
      expect(asChat([typed], terminal), typed).toEqual(["chat", "--tui", typed]);
    const long = `what is ${"Ab".repeat(50_000)}`;
    const before = performance.now();
    expect(asChat([long], terminal)).toEqual(["chat", "--tui", long]);
    expect(performance.now() - before).toBeLessThan(1_000);
  });

  it("the chat's flags need no chat, in a script either", () => {
    for (const at of [terminal, pipe]) {
      expect(asChat(["--continue"], at)).toEqual(["chat", "--continue"]);
      expect(asChat(["-c"], at)).toEqual(["chat", "--continue"]);
      expect(asChat(["--resume", "shop"], at)).toEqual(["chat", "--resume", "shop"]);
      expect(asChat(["--model=x", "--no-tui"], at)).toEqual(["chat", "--model=x", "--no-tui"]);
      expect(asChat(["-m", "x"], at)).toEqual(["chat", "--model", "x"]);
      expect(asChat(["-p", "say hello"], at)).toEqual(["chat", "-p", "say hello"]);
      expect(asChat(["--print", "say hello"], at)).toEqual(["chat", "-p", "say hello"]);
      expect(asChat(["--prompt", "say hello"], at)).toEqual(["chat", "-p", "say hello"]);
      expect(asChat(["--prompt=say hello"], at)).toEqual(["chat", "-p", "say hello"]);
      expect(asChat(["--print=a=b", "--json"], at)).toEqual(["chat", "-p", "a=b", "--json"]);
    }
    for (const typed of [["--version"], ["-v"], ["--help"], ["-h"], ["--json"], ["--yes"]]) expect(asChat(typed, terminal)).toBeUndefined();
  });
});
