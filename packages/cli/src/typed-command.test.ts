import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runMain } from "./cli-main.js";
import { registeredCommands } from "./cli-registered-commands.js";
import { publicHelpFamilies, unknownCommandHint } from "./help-public.js";
import {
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
      "A flag comes after a command, for example: omega chat --model openai:gpt-4o-mini",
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

  it("takes a file for an agent file when its own name holds agent and it ends in .json, in any case", () => {
    const hint = (word: string): string | undefined => typedWordHint(word, [], () => undefined, {});
    const runs = (spec: string): string => `To run an agent file, type: omega run --spec ${spec}`;
    expect(hint("my-agent.json")).toBe(runs("my-agent.json"));
    expect(hint("agent.json")).toBe(runs("agent.json"));
    expect(hint("Agents/MyAgent.JSON")).toBe(runs("Agents/MyAgent.JSON"));
    expect(hint("notes/AGENTS.Json")).toBe(runs("notes/AGENTS.Json"));
    expect(hint("agent/my-agent.json")).toBe(runs("agent/my-agent.json"));
    // The long s (U+017F) is an s to a case-blind match.
    expect(hint("agent.j\u017fon")).toBe(runs('"agent.j\u017fon"'));
    for (const word of [
      "x.json",
      "agent/notes.json",
      "agent\\notes.json",
      "agent.json.bak",
      "agentjson",
      "gent.json",
      "agent.jso",
    ])
      expect(hint(word), word).toBeUndefined();
  });

  it("reads a long word in time linear in its length", () => {
    const hint = (word: string): string | undefined => typedWordHint(word, [], () => undefined, {});
    const started = performance.now();
    expect(hint(`${"agent".repeat(50_000)}.jso`)).toBeUndefined();
    expect(hint(`${"agent".repeat(50_000)}.json`)).toMatch(
      /^To run an agent file, type: omega run --spec agent/u,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
