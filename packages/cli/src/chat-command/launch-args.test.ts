import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { chatAttachmentArguments, chatPromptArgument, expandBackendModelArgument, hasEmptyChatPromptArgument, pluginDirectoriesFromChatArgs, normalizeChatShortFlags, separateFlagValues, singleTurnInput, splitAtPromptText, splitBackendAndModelFlags, withContinueFlag, withoutScriptTitle } from "./launch-args.js";
import { PASSED_OVER_TOKEN, passedOverFlag, passedOverLines } from "./joined-flags.js";
import { chatContinueWord, parseChatContinueFlag } from "../chat/session-switch.js";
import { valueAfter } from "../chat/utils.js";
import { chatArgsWithResume, CHAT_TUI_BOOL_FLAGS, CHAT_TUI_VALUE_FLAGS, chatLaunchError, unknownChatTuiFlags } from "./tui-routing.js";

describe("expandBackendModelArgument: the glued form and the echo model", () => {
  it("reads --backend=x and --model=x as --backend x and --model x, and leaves prompt text after -- alone", () => {
    expect(expandBackendModelArgument(["--backend=echo", "hi"])).toEqual(["--backend", "echo", "hi"]);
    expect(expandBackendModelArgument(["--model=openai:gpt-4o"])).toEqual(["--backend", "openai", "--model", "gpt-4o"]);
    expect(expandBackendModelArgument(["--backend="])).toEqual(["--backend="]);
    expect(expandBackendModelArgument(["--", "--model=echo"])).toEqual(["--", "--model=echo"]);
  });

  it("reads a local model's tag as part of its name, not as a provider and a model", () => {
    for (const model of ["mistral:7b", "mistral:latest", "qwen:0.5b", "mistral:7b-instruct-q4_K_M", "qwen2.5:3b"]) {
      expect(expandBackendModelArgument(["--model", model])).toEqual(["--model", model]);
    }
    expect(expandBackendModelArgument(["--model", "ollama:qwen2.5:3b"])).toEqual(["--backend", "ollama", "--model", "qwen2.5:3b"]);
    expect(expandBackendModelArgument(["--model", "ollama:mistral:7b"])).toEqual(["--backend", "ollama", "--model", "mistral:7b"]);
    expect(expandBackendModelArgument(["--model", "mistral:mistral-large-latest"])).toEqual(["--backend", "mistral", "--model", "mistral-large-latest"]);
  });

  it("withContinueFlag turns -c and -c=<title> into --continue before --", () => {
    expect(withContinueFlag(["-c"])).toEqual(["--continue"]);
    expect(withContinueFlag(["-c", "Parser Fix"])).toEqual(["--continue", "Parser Fix"]);
    expect(withContinueFlag(["-c=Parser Fix"])).toEqual(["--continue=Parser Fix"]);
    expect(withContinueFlag(["--", "-c"])).toEqual(["--", "-c"]);
  });

  it("--model echo names the echo backend, so a saved backend does not answer for it", () => {
    expect(expandBackendModelArgument(["--model", "echo"])).toEqual(["--backend", "echo", "--model", "echo"]);
    expect(expandBackendModelArgument(["--backend", "groq", "--model", "echo"])).toEqual(["--backend", "groq", "--model", "echo"]);
  });
});

describe("chatPromptArgument", () => {
  it("collects the positional tokens into one prompt and keeps the flags", () => {
    expect(chatPromptArgument(["--json", "hello"])).toEqual({ text: "hello", rest: ["--json"] });
    expect(chatPromptArgument(["--json", "summarise", "this", "repo"])).toEqual({ text: "summarise this repo", rest: ["--json"] });
  });

  it("never takes a value flag's value as the prompt", () => {
    expect(chatPromptArgument(["--model", "gpt-5", "--backend", "openai", "--json", "hi there"])).toEqual({
      text: "hi there",
      rest: ["--model", "gpt-5", "--backend", "openai", "--json"]
    });
    expect(chatPromptArgument(["--continue=release notes"])).toBeUndefined();
    expect(chatPromptArgument(["--model=gpt-5", "hi"])).toEqual({ text: "hi", rest: ["--model=gpt-5"] });
  });

  it("reads the word after a bare --continue as the prompt for the continued session", () => {
    expect(chatPromptArgument(["--continue", "fix the failing test"])).toEqual({ text: "fix the failing test", rest: ["--continue"] });
    expect(chatPromptArgument(["--continue=parser fix", "and add a test"])).toEqual({ text: "and add a test", rest: ["--continue=parser fix"] });
  });

  it("reads a word that starts with a dash and white space as the prompt, and any other word with a dash as a flag", () => {
    for (const text of ["- milk and eggs", "-\tmilk", "-\nmilk", "- --json"]) {
      expect(chatPromptArgument(["--json", text]), text).toEqual({ text, rest: ["--json"] });
      expect(hasEmptyChatPromptArgument([text]), text).toBe(false);
    }
    for (const token of ["-", "- ", "-foo", "-5 plus 3", "-m", "-- milk", "--foo bar"]) {
      expect(chatPromptArgument([token, "hi"]), token).toEqual({ text: "hi", rest: [token] });
    }
    // The value of a flag stays its value.
    expect(chatPromptArgument(["--session", "- a", "hi"])).toEqual({ text: "hi", rest: ["--session", "- a"] });
  });

  it("returns undefined when there is no prompt", () => {
    expect(chatPromptArgument([])).toBeUndefined();
    expect(chatPromptArgument(["--json", "--backend", "echo"])).toBeUndefined();
    expect(chatPromptArgument(["--json", "  "])).toBeUndefined();
  });

  it("treats every token after -- as positional prompt text, even when starting with -", () => {
    expect(chatPromptArgument(["--json", "--events", "--", "- You are given a PyTorch state dictionary"])).toEqual({
      text: "- You are given a PyTorch state dictionary",
      rest: ["--json", "--events"]
    });
    expect(chatPromptArgument(["--json", "--", "--not-a-flag", "rest"])).toEqual({
      text: "--not-a-flag rest",
      rest: ["--json"]
    });
  });

  it("yields the prompt as the only line of input", async () => {
    const lines: string[] = [];
    for await (const line of singleTurnInput("hello")) {
      lines.push(line);
    }
    expect(lines).toEqual(["hello"]);
  });
});

describe("separateFlagValues", () => {
  const split = CHAT_TUI_VALUE_FLAGS.filter((flag) => passedOverFlag(`${flag}=x`) === undefined);

  it("gives a flag that counts the same two arguments in both forms", () => {
    expect(split).toContain("--backend");
    expect(split).toContain("--model");
    for (const flag of split) expect(separateFlagValues([`${flag}=a=b c`, "hi"]), flag).toEqual([flag, "a=b c", "hi"]);
  });

  it("keeps the place of a flag 1.9 passed over, and says on stderr how to write it", () => {
    const passed = CHAT_TUI_VALUE_FLAGS.filter((flag) => !split.includes(flag));
    expect(passed.length).toBeGreaterThan(15);
    for (const flag of passed) {
      expect(separateFlagValues(["--continue", `${flag}=a=b c`, "hi"]), flag).toEqual(["--continue", PASSED_OVER_TOKEN, "hi"]);
      const lines = passedOverLines([`${flag}=secret`], "/here");
      expect(lines, flag).toHaveLength(1);
      expect(lines[0], flag).toMatch(new RegExp(`^omega chat: ${flag}=<value> (?:was left out|is NOT in force): .* Write ${flag} \\S+\\.\\n$`, "u"));
      expect(passedOverLines([`${flag}=a`, flag, "b", `${flag}=c`], "/here"), flag).toEqual([]);
      expect(passedOverLines([`${flag}=a`, `${flag}=c`], "/here"), flag).toHaveLength(1);
    }
    for (const limit of ["--max-turns", "--max-retries", "--token-budget", "--cost-budget-usd", "--context-window", "--max-output-tokens", "--learning"]) {
      expect(passedOverLines([`${limit}=1`], "/here")[0], limit).toContain(" is NOT in force: ");
    }
    expect(passedOverLines(["--learning=on"], "/here")[0]).toContain(" Write --learning on|off.");
    expect(passedOverLines(["--workspace=/other"], "/here")[0]).toContain("This chat works in /here. Write --workspace <dir>.");
    expect(passedOverLines(["--backend=x", "--model=m", "--continue=t", "--user=u"], "/here")).toEqual([]);
  });

  it("the words around a passed-over flag are read as they are around any other flag", () => {
    const words = (args: readonly string[]) => chatPromptArgument(separateFlagValues(args))?.text;
    for (const flag of ["--project=p2", "--max-turns=5", "--session=s1", "--effort=low"]) {
      expect(words(["--continue", flag, "do it"]), flag).toBe("do it");
      expect(words(["--continue", "notes", flag, "do it"]), flag).toBe(words(["--continue", "notes", "--json", "do it"]));
      expect(words(["-p", flag, "do it"]), flag).toBe(words(["-p", "--json", "do it"]));
      expect(words(["do it", flag]), flag).toBe("do it");
    }
  });

  it("reads generated lines as 1.9 did: a passed-over flag changes no more than a switch without an effect in its place", () => {
    let seed = 7;
    const below = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(items: readonly T[]): T => items[below(items.length)]!;
    const passed = CHAT_TUI_VALUE_FLAGS.filter((flag) => !split.includes(flag));
    const others = [["--continue"], ["--continue", "notes"], ["--session", "s1"], ["--json"], ["--max-turns", "3"], ["--project", "p"], ["--workspace", "/w"], ["-p", "do it"], ["-p"], ["do it"], ["--model", "m"], ["--mcp"], ["--"]];
    const read = (args: readonly string[]) => {
      const line = splitAtPromptText(separateFlagValues(args)), all = [...line.flags, ...line.promptText];
      return {
        words: chatPromptArgument(all)?.text,
        continued: parseChatContinueFlag(line.flags),
        title: chatContinueWord(line.flags),
        values: ["--session", "--max-turns", "--project", "--workspace", "--model", "--mcp"].map((flag) => valueAfter(line.flags, flag)),
        refused: chatLaunchError(all, {})?.message,
      };
    };
    for (let line = 0; line < 3000; line += 1) {
      const parts = Array.from({ length: 1 + below(6) }, () => (below(2) === 0 ? pick(others) : [`${pick(passed)}=${pick(["1", "abc", "/no/such", "-1", "--json", "a=b c"])}`]));
      const args = parts.flat();
      const end = args.indexOf("--");
      const as19 = args.map((token, index) => ((end < 0 || index < end) && passedOverFlag(token) !== undefined ? "--no-sleep-inhibitor" : token));
      expect(read(args), args.join(" ")).toEqual(read(as19));
    }
  });

  it("says that a switch with a value is not in force, unless the value says off or the switch is there too", () => {
    for (const flag of CHAT_TUI_BOOL_FLAGS.filter((name) => name !== "--continue")) {
      expect(passedOverLines([`${flag}=true`], "/here"), flag).toEqual([`omega chat: ${flag}=<value> is NOT in force: this flag takes no value. Write ${flag}.\n`]);
    }
    expect(passedOverLines(["--preaction-deny=false", "--json=1", "--json", "--continue=notes"], "/here")).toEqual([]);
  });

  it("counts --backend= and --model= only where the two-word form is not there too, and never a value that starts with -", () => {
    expect(separateFlagValues(["--model=a", "--model", "b"])).toEqual([PASSED_OVER_TOKEN, "--model", "b"]);
    expect(separateFlagValues(["--model=-1", "--backend=--json"])).toEqual([PASSED_OVER_TOKEN, PASSED_OVER_TOKEN]);
    for (const flag of ["--sandbox-network", "--permission-profile", "--sandbox-egress-allowlist", "--user", "--timeout"]) {
      expect(separateFlagValues([`${flag}=-1`]), flag).toEqual([`${flag}=-1`]);
    }
  });

  it("--continue=<title> stays for the full screen a person starts, and is passed over elsewhere", () => {
    expect(separateFlagValues(["--continue=notes", "--continue="])).toEqual(["--continue=notes", PASSED_OVER_TOKEN]);
    expect(withoutScriptTitle(["--json", "--continue=notes"], true)).toEqual(["--json", "--continue=notes"]);
    expect(withoutScriptTitle(["--continue=notes", "do it"], false)).toEqual([PASSED_OVER_TOKEN, "do it"]);
  });

  it("leaves everything else as it was typed", () => {
    for (const args of [
      ["--model", "x", "hi"],
      ["--modell=x"],
      ["--=x", "=x", "a=b", "-m=x"],
      ["--", "--model=x", "--project=p"],
      ["--model=", "--project="],
      ...CHAT_TUI_BOOL_FLAGS.map((flag) => [`${flag}=true`]),
    ]) {
      expect(separateFlagValues(args), args.join(" ")).toEqual(args);
    }
    expect(unknownChatTuiFlags(separateFlagValues(["--modell=x", "--project=p"]))).toEqual(["--modell"]);
  });

  it("a value that is missing or reads as another flag is refused in both forms", () => {
    for (const args of [["--model="], ["--model", ""], ["--timeout=--json"], ["--model", "--json"], ["--session= "]]) {
      expect(chatLaunchError(separateFlagValues(args), {}), args.join(" ")).toMatchObject({ exitCode: 1 });
    }
    expect(chatLaunchError(separateFlagValues(["--image=--odd.png"]), {})).toBeUndefined();
  });
});

describe("splitAtPromptText", () => {
  it("gives the flags before -- and the prompt text after it", () => {
    expect(splitAtPromptText(["--json", "hi"])).toEqual({ flags: ["--json", "hi"], promptText: [] });
    expect(splitAtPromptText(["--json", "--", "--model=x", "--", "y"])).toEqual({ flags: ["--json"], promptText: ["--", "--model=x", "--", "y"] });
  });

  it("no flag in the prompt text refuses the launch, and an empty prompt still does", () => {
    for (const flag of [...CHAT_TUI_VALUE_FLAGS, "--nope", "--provider"]) {
      for (const text of [[flag], [`${flag}=`], [`${flag}=x`], [flag, "x"]]) {
        expect(chatLaunchError(["--", ...text], {}), text.join(" ")).toBeUndefined();
      }
    }
    expect(chatLaunchError(["--", ""], {})).toMatchObject({ exitCode: 2 });
  });
});

describe("chatAttachmentArguments", () => {
  it("extracts repeatable image and file flags without changing their order", () => {
    expect(chatAttachmentArguments(["--json", "--image", "one.png", "look", "--attach=notes.pdf", "--image", "two.webp"]))
      .toEqual({
        rest: ["--json", "look"],
        attachments: [
          { kind: "image", path: "one.png" },
          { kind: "file", path: "notes.pdf" },
          { kind: "image", path: "two.webp" },
        ],
      });
  });
});


describe("pluginDirectoriesFromChatArgs", () => {
  it("resolves repeatable plugin directories against the workspace", () => {
    expect(pluginDirectoriesFromChatArgs(["--plugin-dir", "plugins/demo", "--plugin-dir=/tmp/dev"], "/workspace")).toEqual([
      "/workspace/plugins/demo",
      "/tmp/dev"
    ]);
  });
});

describe("expandBackendModelArgument", () => {
  it("turns --model <backend>:<model> into --backend and --model", () => {
    expect(expandBackendModelArgument(["--json", "--model", "openai:gpt-4o-mini"])).toEqual([
      "--json",
      "--backend",
      "openai",
      "--model",
      "gpt-4o-mini"
    ]);
    expect(expandBackendModelArgument(["--model", "ollama:qwen2.5:3b"])).toEqual(["--backend", "ollama", "--model", "qwen2.5:3b"]);
  });

  it("leaves an explicit --backend, a bare id and an unknown prefix alone", () => {
    const withBackend = ["--backend", "ollama", "--model", "qwen2.5:3b"];
    expect(expandBackendModelArgument(withBackend)).toBe(withBackend);
    const bare = ["--model", "gpt-4o-mini"];
    expect(expandBackendModelArgument(bare)).toBe(bare);
    const unknown = ["--model", "qwen2.5:3b"];
    expect(expandBackendModelArgument(unknown)).toBe(unknown);
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "..", "dist", "index.js");

/** The built CLI with no credentials in reach: an empty HOME and only PATH inherited. */
describe.skipIf(!existsSync(bin))("omega chat --json from a script (built CLI, no credentials)", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-chat-json-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  // These tests only wait for a program to end, so the worker would stay silent until the last one is done.
  // Vitest gives up on a worker that is silent for sixty seconds.
  afterEach(() => new Promise<void>((resolve) => { setImmediate(resolve); }));

  const run = (args: string[], extraEnv: Record<string, string> = {}, input = ""): { status: number | null; stdout: string; stderr: string; home: string } => {
    const home = mkdtempSync(path.join(scratch, "home-"));
    const cwd = mkdtempSync(path.join(scratch, "cwd-"));
    const result = spawnSync(process.execPath, [bin, ...args], {
      cwd,
      encoding: "utf8",
      input,
      timeout: 120_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", ...extraEnv }
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, home };
  };
  const records = (stdout: string): Array<Record<string, unknown>> =>
    stdout
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it("a positional prompt is answered: one JSON turn record, exit 0", () => {
    const result = run(["chat", "--json", "--backend", "echo", "hello"]);
    expect(result.status, result.stderr).toBe(0);
    const turns = records(result.stdout);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ turn: 1, input: "hello" });
    expect(String(turns[0]!.content)).toContain("Echo: hello");
    expect(String(turns[0]!.content)).not.toContain("/login");
  }, 150_000);

  it("what follows -- is the prompt, whatever flag it spells", () => {
    for (const text of ["--workspace=x", "--workspace x", "--worktree=w", "--help", "--user= --spend-daily-usd 5 --timeout x"]) {
      const result = run(["chat", "--json", "--backend", "echo", "--", ...text.split(" ")]);
      expect(result.status, `${text}: ${result.stdout}${result.stderr}`).toBe(0);
      expect(records(result.stdout)).toEqual([expect.objectContaining({ turn: 1, input: text })]);
    }
    // The start before the chat reads no flag there either: the line about a profile name, which a help page skips, is there.
    const named = run(["chat", "--backend", "echo", "--", "--help"], { OMEGA_PROFILE: "../x" });
    expect(named.status, named.stderr).toBe(0);
    expect(named.stdout).toContain("Echo: --help");
    expect(named.stderr).toContain("OMEGA_PROFILE");
  }, 300_000);

  it("--json --model echo is an explicit quiet offline choice", () => {
    const result = run(["chat", "--json", "--model", "echo", "hello"]);
    expect(result.status, result.stderr).toBe(0);
    const turns = records(result.stdout);
    expect(turns).toHaveLength(1);
    expect(String(turns[0]!.content)).toBe("Echo: hello");
    expect(result.stdout).not.toContain("No model is connected");
    expect(result.stdout).not.toContain("/login to connect a model");
  }, 150_000);

  it("--model <vendor>:<model> with no key fails with JSON naming the key, exit 1, never echo", () => {
    const result = run(["chat", "--json", "--model", "openai:gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    const [record] = records(result.stdout);
    expect(JSON.stringify(record)).toContain("OPENAI_API_KEY");
    expect(result.stdout).not.toContain("Echo:");
    // The detail keeps the whole key-file path, however long the home directory (it was cut at 180 characters).
    const detail = String((record!.setupRequired as Record<string, unknown>).detail);
    expect(result.home.length).toBeGreaterThan(20);
    expect(detail.endsWith(`${result.home}/.omega/openai.key.`)).toBe(true);
    // The last record says the message was not sent and gives shell commands: there is no session for
    // setup mode's /retry-start or /exit.
    const last = records(result.stdout).at(-1)!;
    expect(last).toMatchObject({
      turn: 1,
      input: "hello",
      recovery: {
        protocol: "omega-chat-one-shot-startup-failure/v0",
        status: "not-sent",
        fix: "run `omega setup` (or set OPENAI_API_KEY), then run this command again.",
        next: ["omega login openai --api-key", "omega setup"]
      }
    });
    expect(result.stdout).not.toContain("startupRemediationBlock");
    expect(JSON.stringify(last)).not.toMatch(/\/retry-start|\/exit/u);
  }, 150_000);

  it("--json with no key: neither record names a slash command (the first one was setup mode's 28 KB receipt with /retry)", () => {
    for (const model of ["openai/gpt-4o-mini", "anthropic/claude-sonnet-4-5", "gemini/gemini-2.5-flash", "openai:gpt-4o-mini"]) {
      const result = run(["chat", "--json", "--model", model, "hello"]);
      expect(result.status, result.stdout).toBe(1);
      const all = records(result.stdout);
      expect(all, result.stdout).toHaveLength(2);
      expect(all[0]!.setupRequired).toMatchObject({
        protocol: "omega-chat-one-shot-setup-required/v0",
        status: "setup-required",
        cause: "startup-auth-failure"
      });
      expect(Object.keys(all[0]!)).toEqual(["setupRequired"]);
      // Paths are not commands: the scratch directory (and its realpath) is taken out before looking for `/word`.
      const text = [scratch, realpathSync(scratch)].reduce((out, dir) => out.split(dir).join("<scratch>"), result.stdout);
      expect(text, model).not.toMatch(/(^|[\s"'`(|[])\/[a-z][a-z-]*/mu);
      expect(result.stdout.length, model).toBeLessThan(2_000);
    }
  }, 300_000);

  it("--backend bedrock with no --model says to pass one, not to run `omega setup` and the same command again", () => {
    const human = run(["chat", "--backend", "bedrock", "hello"]);
    expect(human.status).toBe(1);
    expect(human.stdout).toMatch(/next +omega chat --backend bedrock --model <id>/u);
    const json = run(["chat", "--json", "--backend", "bedrock", "hello"]);
    expect(records(json.stdout)[0]!.setupRequired).toMatchObject({ backend: "bedrock", model: "<id>" });
    expect(records(json.stdout).at(-1)).toMatchObject({ recovery: { fix: "next: omega chat --backend bedrock --model <id>", next: [] } });
    expect(`${human.stdout}${json.stdout}`).not.toMatch(/omega setup|--model bedrock/u);
  }, 150_000);

  it("--model <vendor>/<model> with no key names that vendor, never echo, and a command that stores its key", () => {
    const json = run(["chat", "--json", "--model", "openai/gpt-4o-mini", "hello"]);
    expect(json.status).toBe(1);
    const setup = records(json.stdout)[0]!.setupRequired as Record<string, unknown>;
    expect(setup).toMatchObject({ backend: "openai", model: "openai/gpt-4o-mini" });
    expect(String(setup.detail)).toContain("Store one with `omega login openai --api-key`, or set OPENAI_API_KEY.");
    expect(json.stdout).not.toContain("providers add");
    expect(records(json.stdout).at(-1)).toMatchObject({ recovery: { next: ["omega login openai --api-key", "omega setup"] } });
    const human = run(["chat", "--model", "openai/gpt-4o-mini", "hello"]);
    expect(human.status).toBe(1);
    expect(human.stdout).toContain("⚠ Omega can't chat yet: openai could not start — No openai credential is configured here.");
    expect(human.stdout).toContain("Fix: run `omega setup` (or set OPENAI_API_KEY), then run this command again.");
    expect(`${human.stdout}${json.stdout}`).not.toMatch(/echo could not start|"backend":"echo"/u);
    // The resolver's code stays in the JSON detail for scripts; the human line starts at the words.
    expect(human.stdout).not.toContain("no_credential");
  }, 150_000);

  it("--backend gateway with no OMEGA_MODEL_BASE_URL and the prompt piped in names the endpoint as the fix", () => {
    // The piped start opens the startup shell, which said "run `omega setup` in another terminal, then type
    // /retry-start here". Neither sets the endpoint, and a variable set in another terminal does not reach this chat.
    const piped = run(["chat", "--backend", "gateway"], {}, "what is in notes.txt?\n");
    expect(piped.stdout).toContain("Omega can't chat yet: gateway could not start — The gateway backend needs an OpenAI-compatible endpoint");
    expect(piped.stdout).toContain("Fix: /exit, then set OMEGA_MODEL_BASE_URL to an OpenAI-compatible endpoint (and OMEGA_MODEL_API_KEY when it needs a key) and start omega chat again.");
    expect(piped.stdout).not.toContain("omega setup` in another terminal");
  }, 150_000);

  it("OMEGA_CHAT_LIVE with no OMEGA_MODEL_BASE_URL names the gateway it selected, never echo", () => {
    // chat --help: "then OMEGA_CHAT_LIVE selects the gateway, which needs OMEGA_MODEL_BASE_URL". The start failed
    // naming "echo could not start", and --json recorded "backend":"echo".
    const human = run(["chat", "hello"], { OMEGA_CHAT_LIVE: "1" });
    expect(human.status).toBe(1);
    expect(human.stdout).toContain("Omega can't chat yet: gateway could not start — The gateway backend needs an OpenAI-compatible endpoint");
    const json = run(["chat", "--json", "hello"], { OMEGA_CHAT_LIVE: "1" });
    expect(json.status).toBe(1);
    expect(records(json.stdout)[0]!.setupRequired).toMatchObject({ backend: "gateway" });
    expect(`${human.stdout}${json.stdout}`).not.toMatch(/echo could not start|"backend":"echo"/u);
    // The fix is the endpoint: `omega setup` and OMEGA_MODEL_API_KEY alone do not start the gateway.
    expect(human.stdout).toContain("Fix: set OMEGA_MODEL_BASE_URL to an OpenAI-compatible endpoint (and OMEGA_MODEL_API_KEY when it needs a key)");
    expect(human.stdout).not.toContain("omega setup");
    expect(records(json.stdout).at(-1)).toMatchObject({ recovery: { next: [], fix: expect.stringContaining("OMEGA_MODEL_BASE_URL") } });
  }, 150_000);

  it("--model with no backend fails with JSON, exit 1, never echo", () => {
    const result = run(["chat", "--json", "--model", "gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    const [record] = records(result.stdout);
    expect(JSON.stringify(record)).toContain("names no backend");
    // The hint is the <vendor>:<model> form this launch takes, not a registry route that goes elsewhere.
    expect(JSON.stringify(record)).toContain("--model <vendor>:gpt-4o-mini");
    expect(JSON.stringify(record)).not.toContain("<vendor>/<model>");
    expect(result.stdout).not.toContain("Echo:");
  }, 150_000);

  // Without --json the prompt argument is still one turn with no session after it, so the screen never
  // offers setup mode's /retry-start, /now or /exit: it names the fix and exits 1.
  it("a human launch with no key says to run this command again after setup, once, exit 1", () => {
    const result = run(["chat", "--model", "openai:gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("⚠ Omega can't chat yet: openai could not start — No openai credential found.");
    expect(result.stdout).toContain("Fix: run `omega setup` (or set OPENAI_API_KEY), then run this command again.");
    expect(result.stdout).toContain("The message was not sent.");
    expect(result.stdout.split("Omega can't chat yet").length).toBe(2);
    expect(result.stdout).not.toMatch(/\/retry-start|\/exit|\/now|Echo:/u);
  }, 150_000);

  it("a human launch with a model and no backend names the missing backend, not echo", () => {
    const result = run(["chat", "--model", "gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("⚠ Omega can't chat yet: --model gpt-4o-mini names no backend, and none is configured");
    expect(result.stdout).toContain("start again with --model <vendor>:gpt-4o-mini");
    expect(result.stdout).not.toMatch(/echo could not start|<vendor>\/<model>|\/retry-start|Echo:/u);
  }, 150_000);
});

describe("splitBackendAndModelFlags", () => {
  it("reads --backend=<name> and --model=<id> as the two-word form", () => {
    expect(splitBackendAndModelFlags(["--backend=openai", "--model=gpt-4o-mini", "hi"])).toEqual(["--backend", "openai", "--model", "gpt-4o-mini", "hi"]);
  });

  it("leaves other flags, an empty value and everything after -- alone", () => {
    const args = ["--max-turns=3", "--backend=", "--", "--model=x"];
    expect(splitBackendAndModelFlags(args)).toEqual(args);
  });
});

describe("chatArgsWithResume", () => {
  const elsewhere = (args: readonly string[]) => chatArgsWithResume(args, () => false);

  it("reads --resume, with or without a title, as --continue", () => {
    expect(elsewhere(["--resume"])).toEqual({ args: ["--continue"], named: false });
    expect(elsewhere(["--model", "m", "--resume", "release notes"])).toEqual({ args: ["--model", "m", "--continue", "release notes"], named: true });
    expect(elsewhere(["--resume=release notes", "do it", "--json"])).toEqual({ args: ["--continue", "release notes", "do it", "--json"], named: true });
  });

  it("where the full screen opens, a word alone is the title, and more words are the prompt for that chat", () => {
    const others: (readonly string[])[] = [];
    const opens = (args: readonly string[]) => { others.push(args); return true; };
    // Without a word a person chooses from the list of chats.
    expect(chatArgsWithResume(["--model", "m", "--resume"], opens)).toEqual({ args: ["--model", "m"], named: false, list: true });
    expect(others.splice(0)).toEqual([["--model", "m"]]);
    expect(chatArgsWithResume(["--model", "m", "--resume", "release notes", "--plain"], opens)).toEqual({ args: ["--model", "m", "--continue=release notes", "--plain"], named: true });
    expect(chatArgsWithResume(["--resume=notes"], opens).args).toEqual(["--continue=notes"]);
    expect(others).toEqual([["--model", "m", "--plain"], []]);
    expect(chatArgsWithResume(["--resume", "release notes", "do", "it", "--plain"], opens)).toEqual({ args: ["--continue", "release notes", "do", "it", "--plain"], named: true });
    expect(chatArgsWithResume(["--resume=release notes", "do it"], opens)).toEqual({ args: ["--continue", "release notes", "do it"], named: true });
  });

  it("leaves argv alone without the flag, after --, or when another flag already picks the session", () => {
    for (const args of [["-p", "hi"], ["--json", "--", "--resume"], ["--continue", "--resume"], ["--session", "s", "--resume"]]) {
      expect(elsewhere(args)).toEqual({ args, named: false });
    }
  });
});

describe("normalizeChatShortFlags (-c / -r short-flag parity for omega chat)", () => {
  it("normalizes -c, -c=query, and -c query to --continue", () => {
    expect(normalizeChatShortFlags(["-c"])).toEqual(["--continue"]);
    expect(normalizeChatShortFlags(["-c=release notes"])).toEqual(["--continue=release notes"]);
    expect(normalizeChatShortFlags(["-c", "release notes"])).toEqual(["--continue", "release notes"]);
    expect(normalizeChatShortFlags(["--model", "m", "-c", "hi"])).toEqual(["--model", "m", "--continue", "hi"]);
    expect(separateFlagValues(["-c"])).toEqual(["--continue"]);
    expect(separateFlagValues(["-c=notes"])).toEqual(["--continue=notes"]);
  });

  it("leaves -c untouched after -- so -p -- \"-c\" stays literal prompt text", () => {
    expect(normalizeChatShortFlags(["-p", "--", "-c"])).toEqual(["-p", "--", "-c"]);
    expect(separateFlagValues(["-p", "--", "-c"])).toEqual(["-p", "--", "-c"]);
    expect(chatPromptArgument(separateFlagValues(["-p", "--", "-c"]))?.text).toBe("-c");
  });
});
