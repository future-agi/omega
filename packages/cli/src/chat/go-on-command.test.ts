/**
 * Whoever types a command that Omega names to go on with a chat goes on with at least the protection and the limits of the
 * first start. The first test is the list: a new start option fails it until somebody says what the command does with it.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_TUI_KNOWN_FLAGS, chatLaunchError } from "../chat-command/tui-routing.js";
import {
  goOnCommand,
  rememberLaunch,
  START_OPTIONS,
  UNNAMED_ENVIRONMENT,
} from "./go-on-command.js";
import { goOnWithNewLimit } from "./hard-budget.js";
import { CHAT_CONTRACT_VERIFIER_FLAG } from "./headless-contract-verifier.js";
import { chatHelpText } from "./help-text.js";
import { resolveLearningEnabled } from "./learning-workflow.js";
import { oneShotFailureContext } from "./one-shot-turn-failure.js";
import { SOCIETY_MEMBER_COPIES_FLAG } from "./society-member-copies.js";
import { CHAT_VERIFY_TREE_FLAG } from "./verify-tree.js";

afterEach(() => rememberLaunch([], {}));

const started = (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
  rememberLaunch(args, env);
  return goOnCommand();
};
/** The words of a command as a shell hands them over. */
const typed = (command: string): string[] =>
  command
    .match(/"[^"]*"|\S+/gu)!
    .slice(2)
    .map((word) => word.replace(/^"|"$/gu, ""));

describe("the list of start options", () => {
  // The chat takes these out of its words before the check of the start sees them.
  const taken = [
    CHAT_VERIFY_TREE_FLAG,
    CHAT_CONTRACT_VERIFIER_FLAG,
    SOCIETY_MEMBER_COPIES_FLAG,
    "--session-messaging",
  ];
  it("holds every option a chat starts with, and no other", () => {
    const helped = chatHelpText()
      .match(/^ {2,4}--[a-z][a-z-]*(?:, --[a-z][a-z-]*)*/gmu)!
      .flatMap((line) => line.match(/--[a-z][a-z-]*/gu)!);
    // Refused at the start, with the command that reads them (spend-cap-guard.ts).
    const known = [...CHAT_TUI_KNOWN_FLAGS, ...taken, ...helped].filter(
      (flag) => !flag.startsWith("--spend-"),
    );
    expect(helped.length).toBeGreaterThan(60);
    expect([...new Set(known)].filter((flag) => !Object.hasOwn(START_OPTIONS, flag))).toEqual([]);
    expect(Object.keys(START_OPTIONS).filter((flag) => !known.includes(flag))).toEqual([]);
  });

  const workFolder = mkdtempSync(path.join(tmpdir(), "omega my work "));
  afterAll(() => rmSync(workFolder, { recursive: true, force: true }));
  const SAMPLE: Readonly<Record<string, string>> = {
    "--permission-profile": "readonly",
    "--sandbox-network": "off",
    "--sandbox-egress-allowlist": "registry.npmjs.org,example.com",
    "--max-budget-usd": "5",
    "--cost-budget-usd": "4",
    "--token-budget": "20000",
    "--max-output-tokens": "4096",
    "--max-turns": "20",
    "--max-retries": "0",
    "--retry-window": "60",
    "--timeout": "5m",
    "--backend": "openai",
    "--model": "gpt-4.1",
    // An existing folder: the start refuses a --workspace that names none (workspace-dir-check.ts).
    "--workspace": workFolder,
    "--context-window": "32000",
    "--effort": "low",
    "--reasoning-effort": "low",
    "--organs": "lean",
    "--verify-gate": "off",
    "--verify-tree": "fast",
    "--contract-verifier": "off",
  };
  const goesAlong = Object.entries(START_OPTIONS).filter(
    ([, goes]) => !["named", "more", "plain"].includes(goes as string),
  );
  it.each(goesAlong)("%s goes along, and the start takes it", (flag, goes) => {
    const words =
      goes === "switch"
        ? [flag]
        : [flag, typeof goes === "object" && "only" in goes ? goes.only : (SAMPLE[flag] ?? "one")];
    const { command, note } = started([...words, "-p", "do it"]);
    expect(note).toBe("");
    expect(typed(command)).toEqual(["--continue", ...words]);
    if (!taken.includes(flag)) expect(chatLaunchError(typed(command))).toBeUndefined();
    if (words.length === 2 && !words[1]!.includes(" "))
      expect(typed(started([words.join("=")]).command)).toEqual(["--continue", ...words]);
  });

  it("leaves out what gives more rights, and names what it can't show without its value", () => {
    const more = Object.keys(START_OPTIONS).filter((flag) => START_OPTIONS[flag] === "more");
    expect(more).toContain("--dangerously-allow-all-tools");
    expect(started([...more, "--trust-directory", "trusted", "--learning", "on"])).toEqual({
      command: "omega chat --continue",
      note: "",
    });
    expect(
      started([
        "--workspace-server",
        "https://me:hunter22@host.example",
        "--api-key",
        "fixture-server-key",
      ]),
    ).toEqual({
      command: "omega chat --continue",
      note: "Add --workspace-server and --api-key as at the first start: what they say is not shown here.",
    });
    const hidden = started(["--org", "sk-ant-go-on-fixture-424242", "--preaction-deny"]);
    expect(hidden).toEqual({
      command: "omega chat --continue --preaction-deny",
      note: "Add --org as at the first start: what it says is not shown here.",
    });
  });

  it.each(["off", "OFF", "false", "0", "no"])(
    "--learning %s goes along: it turns learning off",
    (word) => {
      expect(resolveLearningEnabled(["--learning", word])).toBe(false);
      expect(started(["--learning", word]).command).toBe(
        `omega chat --continue --learning ${word}`,
      );
    },
  );

  it("leaves out full access, also when a profile gives it", () => {
    expect(
      started(["--permission-profile", "full-access", "--permission-profile=readonly"]).command,
    ).toBe("omega chat --continue --permission-profile readonly");
  });

  it("takes no word of the message for the value of an option that has none", () => {
    expect(started(["--effort", "-p", "low"]).command).toBe("omega chat --continue");
  });

  it("repeats an option as often as it was typed, and nothing of the prompt", () => {
    const { command } = started([
      "--sandbox-egress-allowlist",
      "a.example",
      "--sandbox-egress-allowlist=b.example",
      "--",
      "--preaction-deny",
    ]);
    expect(command).toBe(
      "omega chat --continue --sandbox-egress-allowlist a.example --sandbox-egress-allowlist b.example",
    );
  });
});

describe("settings of the environment", () => {
  it("are named, never with their value, unless they give more rights or change nothing here", () => {
    const env = {
      OMEGA_SANDBOX_NETWORK: "none",
      OMEGA_SHELL_CONFINEMENT: "required",
      OMEGA_BROWSER_UPLOADS: "off",
      OMEGA_MODEL_RETRY: "off",
      OMEGA_NEW_NEXT_YEAR: "fixture-value",
    };
    expect(started([], env)).toEqual({
      command: "omega chat --continue",
      note: "Keep OMEGA_SANDBOX_NETWORK, OMEGA_SHELL_CONFINEMENT, OMEGA_BROWSER_UPLOADS, OMEGA_MODEL_RETRY and OMEGA_NEW_NEXT_YEAR set as now.",
    });
    const harmless = {
      OMEGA_SHELL_CONFINEMENT: "off",
      OMEGA_BROWSER_UPLOADS: "1",
      OMEGA_PROFILE: "default",
      OMEGA_TELEMETRY: "0",
      OMEGA_HOME: " ",
      HOME: "/home/me",
      "OMEGA_X; ls": "1",
    };
    expect(started([], harmless).note).toBe("");
  });

  it("are read on Windows in small letters too", () => {
    const { platform } = process;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(started([], { omega_sandbox_network: "none", omega_telemetry: "0" }).note).toBe(
        "Keep OMEGA_SANDBOX_NETWORK set as now.",
      );
      Object.defineProperty(process, "platform", { value: "linux" });
      expect(started([], { omega_sandbox_network: "none" }).note).toBe("");
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it("are counted from the sixth on, and are the ones of the start", () => {
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      ["A", "B", "C", "D", "E", "F", "G"].map((name) => [`OMEGA_${name}`, "1"]),
    );
    const { note } = started([], env);
    expect(note).toBe(
      "Keep OMEGA_A, OMEGA_B, OMEGA_C, OMEGA_D, OMEGA_E and 2 more OMEGA_ settings set as now.",
    );
    env.OMEGA_LATER = "1";
    expect(goOnCommand().note).toBe(note);
  });

  it("that a command does not name are all settings that Omega reads", () => {
    const text = sources()
      .filter(({ file }) => file !== "chat/go-on-command.ts")
      .map((source) => source.text)
      .join("\n");
    expect(Object.keys(UNNAMED_ENVIRONMENT).filter((name) => !text.includes(name))).toEqual([]);
  });
});

const SRC = fileURLToPath(new URL("..", import.meta.url));
const sources = () =>
  readdirSync(SRC, { recursive: true })
    .map((file) => String(file).split(path.sep).join("/"))
    .filter(
      (file) => /\.tsx?$/u.test(file) && !/\.test\.|test-helper|test-support|\.d\.ts$/u.test(file),
    )
    .map((file) => ({ file, text: readFileSync(path.join(SRC, file), "utf8") }));

it("every other text with such a command knows no start whose protection could be lost", () => {
  const WITHOUT_A_START: Readonly<Record<string, string>> = {
    "chat/command-palette.ts": "help",
    "chat/dogfood-surface.ts": "another session, for the people who ship Omega",
    "chat/other-folder-chats.ts":
      "a chat of another folder; the sentence in front of it names the option that this start has and that one has not",
    "chat/session-controls.ts": "the documented form with <id> in a JSON record",
    "chat/session-switch.ts":
      "the documented forms with <id> in a JSON record, and the text of 1.9.0 for scripts",
    "chat/setup-surface.ts": "a new chat on the provider that was set up",
    "runs-command.ts": "the list of saved chats, outside a chat",
    "sessions-command.ts": "help",
    "typed-command.ts": "help, before a chat",
    "welcome.ts": "help",
  };
  const found = sources().flatMap(({ file, text }) => {
    const lines = text
      .split("\n")
      .filter(
        (line) => !/^\s*(?:\*|\/\/|\/\*)/u.test(line) && !/^\s*(?:readonly )?\/\*\*/u.test(line),
      );
    return lines.some((line) =>
      /omega chat --(?:continue\b|session\b(?!-)|workspace [$"'])/u.test(
        line.replace(/\/\*.*?\*\/|\s\/\/ .*$/gu, ""),
      ),
    )
      ? [file]
      : [];
  });
  expect(found.sort()).toEqual(Object.keys(WITHOUT_A_START).sort());
});

describe("the texts with such a command", () => {
  it("name the options at the cost limit, for a person and for a script", () => {
    rememberLaunch(["--backend", "openai", "--preaction-deny", "--max-budget-usd", "5"], {
      OMEGA_PROFILE: "work",
    });
    expect(goOnWithNewLimit(10)).toBe(
      "This chat is saved. Keep OMEGA_PROFILE set as now. To go on with it, start again with a new limit, which counts from zero: omega chat --continue --backend openai --preaction-deny --max-budget-usd 10",
    );
    expect(goOnWithNewLimit(10, "chat-1")).toMatch(
      /: omega chat --session chat-1 --backend openai --preaction-deny --max-budget-usd 10 -p "<next message>"$/u,
    );
  });

  it("name them after a failed -p, next to the provider and model in use", () => {
    rememberLaunch(["--permission-profile", "readonly", "--model", "typed"], {});
    expect(
      oneShotFailureContext(
        ["--backend", "ollama", "--model", "qwen2.5:3b"],
        "qwen2.5:3b",
        "chat-1",
        "chat-1",
      ).resume,
    ).toBe(
      "omega chat --session chat-1 --backend ollama --model qwen2.5:3b --permission-profile readonly",
    );
  });
});

describe("a chat that goes on with the named command", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  /** Runs a command in every message, and keeps what the tool answered. */
  function runner() {
    const answers: string[] = [];
    const provider: ModelProvider = {
      id: "gpt-4.1",
      supports: ["text"],
      async generate({ messages }: ModelRequest): Promise<ModelResponse> {
        // What stands after the message: other notes can come behind the answer of the tool.
        const answer = messages
          .slice(messages.map(({ role }) => role === "user").lastIndexOf(true))
          .find(({ role }) => role === "tool");
        if (answer !== undefined) {
          answers.push(JSON.stringify(answer));
          return { content: "done" };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: `call_${messages.length}`,
              name: "terminal_exec",
              arguments: { command: "echo", args: ["one"] },
            },
          ],
        };
      },
    };
    return { provider, answers };
  }

  it("refuses the same tool as the first one", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "omega-go-on-"));
    folders.push(folder);
    const { provider, answers } = runner();
    const run = async (args: readonly string[]) => {
      let text = "";
      const before = answers.length;
      await chatCommand(["--no-tui", "--lean", ...args], {
        stdin: (async function* () {})(),
        stdout: { isTTY: false, write: (chunk: string) => ((text += chunk), true) },
        provider,
        env: { ...process.env, OMEGA_HOME: folder, OMEGA_PROFILE: "" },
      });
      // The first answer of the tool: the chat may ask the model to go on after it.
      return { text, answer: answers[before] ?? "the tool was not called" };
    };
    const first = await run([
      "--workspace",
      folder,
      "--trust-directory",
      "trusted",
      "--preaction-deny",
      "--verify-tree",
      "fast",
      "--no-learning",
      "-p",
      "run it",
    ]);
    const command = /^session saved — continue it: (.*)$/mu.exec(first.text)?.[1];
    expect(command).toMatch(/ --preaction-deny --verify-tree fast --no-learning$/u);
    const again = await run([...typed(command!), "-p", "again"]);
    const without = await run([
      ...typed(command!).filter((word) => word !== "--preaction-deny"),
      "-p",
      "without it",
    ]);
    for (const { answer } of [first, again])
      expect(answer).toContain("pre-action authorization denied");
    expect(without.answer).toMatch(/exitCode\W+0\b/u);
  }, 60_000);
});
