/**
 * `omega gateway` said that it was live and passed over options without a word: a misspelled one, one that only
 * `omega chat` reads, `--allow=43`, a second id after `--allow`. Now it uses an option in either form, or says before the
 * live line that it is not in force. It starts all the same, and never repeats a word it does not know.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START_OPTIONS } from "../chat/go-on-command.js";
import { CHAT_TUI_KNOWN_FLAGS } from "../chat-command/tui-routing.js";
import type { ChatCommandIo } from "../chat/types.js";
import { createChatTurnRunner } from "./chat-turn.js";
import * as gateway from "./gateway-command.js";

vi.mock("./chat-turn.js", () => ({
  createChatTurnRunner: vi.fn(async () => ({
    runTurn: async () => "",
    model: "mock-model",
    stop: () => {},
  })),
}));

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/getUpdates")) await new Promise((done) => setTimeout(done, 10));
      return { json: async () => ({ ok: true, result: [] }) };
    }),
  );
});
afterEach(() => {
  vi.mocked(createChatTurnRunner).mockClear();
  vi.unstubAllGlobals();
});

/** Starts the bot with a stand-in for Telegram and stops it at its live line. `said`: both streams in the order written. */
async function start(...args: string[]) {
  const before = new Set(process.listeners("SIGTERM"));
  const workspace = mkdtempSync(join(tmpdir(), "omega-gw-options-"));
  let [said, err] = ["", ""];
  const stop = (): void => {
    for (const listener of process.listeners("SIGTERM"))
      if (!before.has(listener)) (listener as () => void)();
  };
  const io: ChatCommandIo = {
    env: {
      TELEGRAM_BOT_TOKEN: "123:FAKE",
      OMEGA_HOME: mkdtempSync(join(tmpdir(), "omega-gw-home-")),
    },
    workspace,
    stdout: {
      write: (text: string) => {
        said += text;
        if (text.includes("live on")) setImmediate(stop);
        return true;
      },
    },
    stderr: {
      write: (text: string) => {
        said += text;
        err += text;
        return true;
      },
    } as NonNullable<ChatCommandIo["stderr"]>,
  };
  const code = await gateway.runGatewayCommand(["--platform", "telegram", ...args], io);
  const live = said.indexOf("live on telegram");
  const [first] = vi.mocked(createChatTurnRunner).mock.calls;
  return { code, said, err, workspace, beforeLive: said.slice(0, live), live, runner: first?.[0] };
}

describe("omega gateway and the options it is given", () => {
  it.each([
    ["a misspelled option", ["--bakcend", "echo"], "Did you mean --backend?"],
    ["an option it does not know", ["--frobnicate"], "argument 5 is NOT in force"],
    ["an option of the setup command", ["--bot-token", "123:secret"], "argument 5 is NOT in force"],
    ["a word of no option", ["start"], "argument 5 is not read"],
    [
      "a second id after --allow",
      ["43"],
      "Only one word after --allow counts: put commas between the ids, or repeat --allow.",
    ],
    ["a limit only omega chat reads", ["--timeout", "5m"], "--turn-timeout <sec>"],
    [
      "a protection only omega chat reads",
      ["--trust-directory", "reduced"],
      "omega permissions trust-directory",
    ],
    ["a protection without its value", ["--permission-profile"], "--permission-profile is NOT in"],
    ["a switch with a value", ["--preaction-deny=true"], "--preaction-deny is NOT in force"],
    ["a limit it cannot use", ["--token-budget", "lots"], "--token-budget is NOT in force"],
    ["an option given twice", ["--model", "a", "--model", "b"], "--model is given more than once"],
    ["an option without a value", ["--session"], "--session is NOT in force: it needs a value."],
    [
      "a fresh start beside a saved chat",
      ["--session", "mine", "--new-session"],
      "--new-session does not count for the direct messages",
    ],
  ])("says before the live line that %s does not count, and starts", async (_what, more, says) => {
    const bot = await start("--allow", "42", ...more);
    expect(bot.code).toBe(0);
    expect(bot.live).toBeGreaterThan(0);
    expect(bot.beforeLive).toContain(says);
    expect(bot.err).toContain(says);
    expect(bot.said).not.toContain("secret");
    expect(bot.said).not.toContain("frobnicate");
  });

  it("names the folder it works in when it is given another one", async () => {
    const bot = await start("--allow", "42", "--workspace", "/srv/elsewhere");
    expect(bot.beforeLive).toContain("--workspace is NOT in force");
    expect(bot.beforeLive).toContain(bot.workspace);
    expect(bot.said).not.toContain("/srv/elsewhere");
  });

  it("uses --flag=value as it uses the two words", async () => {
    const bot = await start("--allow=42", "--allow=43", "--turn-timeout=30", "--model=gpt-5.2");
    expect(bot.said).toContain("allowlist: 42, 43");
    expect(bot.runner?.args).toEqual(expect.arrayContaining(["--model", "gpt-5.2"]));
    expect(bot.err).toBe("");
    vi.mocked(createChatTurnRunner).mockClear();
    const one = await start("--allow", "42", "--session=mine");
    const at = one.runner?.args.indexOf("--session") ?? -1;
    expect(one.runner?.args[at + 1]).toBe("mine");
    expect(one.err).toBe("");
  });

  it("goes on using the two words when both forms are there", async () => {
    const bot = await start("--allow", "42", "--backend=echo", "--backend", "openai");
    const args = bot.runner?.args ?? [];
    expect(args[args.indexOf("--backend") + 1]).toBe("openai");
    expect(bot.err).toContain("--backend is given more than once");
  });

  it("says nothing about options it uses", async () => {
    const used = ["--backend", "echo", "--project", "p", "--permission-profile", "readonly"];
    const limits = ["--max-turns", "5", "--token-budget", "2000", "--no-learning", "--solo"];
    const bot = await start("--allow", "42,43", ...used, ...limits.slice(0, -1));
    expect(bot.err).toBe("");
    expect(bot.live).toBeGreaterThan(0);
  });

  it("knows every option of omega chat, as one it reads or as one it does not", () => {
    const read = [...gateway.GATEWAY_VALUE_OPTIONS, ...gateway.GATEWAY_SWITCHES];
    const known = new Set([...read, ...gateway.CHAT_ONLY_OPTIONS.keys(), "--help"]);
    const ofChat = [...CHAT_TUI_KNOWN_FLAGS, ...Object.keys(START_OPTIONS)];
    expect(ofChat.filter((flag) => !known.has(flag))).toEqual([]);
    expect(read.filter((flag) => gateway.CHAT_ONLY_OPTIONS.has(flag))).toEqual([]);
  });
});
