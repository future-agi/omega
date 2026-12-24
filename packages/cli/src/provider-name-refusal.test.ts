// Lead ruling 273 (1): an unknown provider name never runs as another provider.
//
// At 416d6e089 `omega code-worker chat --provider opneai` (or `antropic`, or `gemni`) built the OpenAI provider: with
// OPENAI_API_KEY set it sent the task to api.openai.com, and without it failed asking for that key. Each command that
// takes a provider name now refuses one it does not know with exit code 2, before any request, naming the closest
// known names: `omega code-worker` (chat, continue, run, repl; also a `--provider` with no name after it), the
// `--provider` of `omega worker` and the other one-shot commands (`createProvider`), `omega model smoke` and
// `smoke-suite`, `omega chat --provider` (the chat names its provider with --backend), and a one-shot `omega chat`
// whose backend (from --backend or a saved config) is a name it does not know. Every name each command lists still
// resolves.
//
// Every command runs through the CLI's own entry point, `runMain` (cli-main.ts), in this process, with a fresh HOME,
// OMEGA_HOME and OMEGA_BRAIN_DIR and no vendor key unless a row gives a stand-in one. A network guard resolves every
// name to 127.0.0.1 and sends every socket to a recording listener there: a row lists each host a command tried to
// reach, and nothing can reach a real host. No model is called.
import dns from "node:dns";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chatProviderBackendChoices, chatProviderCatalog } from "./chat/provider-catalog.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { CLI_VENDOR_PROVIDER_KINDS } from "./cli-model-providers.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { codeWorkerSubcommandArgumentProblem } from "./code-worker-equals-form.js";
import { shownProviderName } from "./provider-name-refusal.js";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const TYPOS = ["opneai", "antropic", "gemni"] as const;
/** A stand-in key, built here: the guard below makes sure no request carrying it leaves the machine. */
const STAND_IN_KEY = ["stand", "in", "key", "for", "tests"].join("-");
const VENDOR_KEYS = [
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY", "COHERE_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "MISTRAL_API_KEY", "OMEGA_MODEL_API_KEY",
  "OMEGA_MODEL_BASE_URL", "OPENAI_BASE_URL", "OMEGA_CODE_WORKER_BASE_URL", "OMEGA_CODE_WORKER_MODEL", "OMEGA_CODE_WORKER_AUTH_MODE",
  "OMEGA_CHAT_LIVE", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "OMEGA_PROVIDERS_FILE"
];

// ---- the network guard: stand-in DNS and a recording listener on 127.0.0.1 ----------------------------------------
const attempts: string[] = [];
const received: string[] = [];
let listener: net.Server;
let port = 0;
const realLookup = dns.lookup;
const realPromisesLookup = dns.promises.lookup;
const realConnect = net.Socket.prototype.connect;

function installRecordingGuard(): void {
  dns.lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    attempts.push(`dns ${hostname}`);
    const done = (typeof options === "function" ? options : callback) as (...args: unknown[]) => void;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    queueMicrotask(() => (all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)));
  }) as typeof dns.lookup;
  dns.promises.lookup = (async (hostname: string) => {
    attempts.push(`dns ${hostname}`);
    return { address: "127.0.0.1", family: 4 };
  }) as typeof dns.promises.lookup;
  net.Socket.prototype.connect = function recordedConnect(this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const options = typeof first === "object" && first !== null ? first as { host?: string; port?: number | string; path?: string } : undefined;
    if (options?.path !== undefined || typeof first === "string") return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    const host = options?.host ?? (typeof args[1] === "string" ? args[1] : undefined);
    const target = options?.port ?? first;
    if (!(host === "127.0.0.1" && Number(target) === port)) attempts.push(`connect ${String(host)}:${String(target)}`);
    const callback = args.find((value) => typeof value === "function");
    const redirected = { ...(options ?? {}), host: "127.0.0.1", port, lookup: undefined };
    return (realConnect as (...a: unknown[]) => net.Socket).call(this, redirected, ...(callback !== undefined ? [callback] : []));
  } as typeof realConnect;
}

beforeAll(async () => {
  listener = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      received.push(String(chunk).split("\r\n")[0]!.replace(/[^\x20-\x7e]/g, "").slice(0, 60) || "(binary)");
      socket.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  port = (listener.address() as net.AddressInfo).port;
  installRecordingGuard();
  await import("./cli-main.js");
}, 120_000);

afterAll(async () => {
  dns.lookup = realLookup;
  dns.promises.lookup = realPromisesLookup;
  net.Socket.prototype.connect = realConnect;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
});

// ---- each row: a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR, no vendor key -------------------------------------------
let home: string;
let work: string;
let previousCwd: string;
let previousExit: typeof process.exitCode;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-provider-name-refusal-"));
  work = path.join(home, "work");
  mkdirSync(work);
  previousCwd = process.cwd();
  process.chdir(home);
  previousExit = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, ".omega-brain"));
  vi.stubEnv("OMEGA_NO_UPDATE_CHECK", "1");
  vi.stubEnv("PATH", path.join(home, "empty-path"));
  for (const key of VENDOR_KEYS) vi.stubEnv(key, undefined);
  attempts.length = 0;
  received.length = 0;
});

afterEach(() => {
  process.chdir(previousCwd);
  process.exitCode = previousExit;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

interface Ran {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Every host the command tried to reach (a name it looked up, a socket it opened), and what the listener received. */
  readonly network: readonly string[];
}

/** `omega <argv>` through `runMain`, as the bin runs it: a thrown error is exit code 1 and its message on standard error. */
async function omega(argv: readonly string[]): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => (out.push(String(chunk)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (err.push(String(chunk)), true)),
    vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => void out.push(`${values.join(" ")}\n`)),
    vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => void err.push(`${values.join(" ")}\n`))
  ];
  let exit: number;
  try {
    const { runMain } = await import("./cli-main.js");
    try {
      await runMain([...argv]);
      exit = Number(process.exitCode ?? 0);
    } catch (error) {
      err.push(`${(error as Error).message}\n`);
      exit = 1;
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
    process.exitCode = undefined;
  }
  return { exit, stdout: out.join(""), stderr: err.join(""), network: [...attempts, ...received.map((line) => `received ${line}`)] };
}

const CODE_WORKER_KNOWN = "Known: echo, claude-code, anthropic, openai, openai-responses, codex.";
const CODE_WORKER_HINT = "For another OpenAI-compatible endpoint, leave out --provider: --base-url <url> --api-key-env <VAR> --model <model> (https://docs.futureagi.com/docs/omega/chat/setup-and-login#configuration).";
const CODE_WORKER_CLOSEST: Record<(typeof TYPOS)[number], string> = {
  opneai: "Closest: openai.",
  antropic: "Closest: anthropic.",
  gemni: "None of the known names is close."
};
/** omega code-worker names only its own provider names, so the name given is never shown. */
const codeWorkerRefusal = (typo: (typeof TYPOS)[number]): string =>
  `omega code-worker has no provider: the --provider name given (not shown), so nothing was run. ${CODE_WORKER_CLOSEST[typo]} ${CODE_WORKER_KNOWN} ${CODE_WORKER_HINT}\n`;
/** `--provider` with no name after it: empty, blank, another flag, or nothing. */
const CODE_WORKER_BLANK_REFUSAL = `omega code-worker read no provider name after --provider, so nothing was run. ${CODE_WORKER_KNOWN} ${CODE_WORKER_HINT}\n`;

describe("lead ruling 273 (1): omega code-worker refuses a provider name it does not know, with exit code 2 and no request", () => {
  it.each(TYPOS.flatMap((typo) => ["chat", "run", "continue"].map((subcommand) => ({ typo, subcommand }))))(
    "code-worker $subcommand --provider $typo, with OPENAI_API_KEY set: exit 2, the closest names, nothing sent (at 416d6e089 it ran as OpenAI)",
    async ({ typo, subcommand }) => {
      vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
      const fresh = path.join(home, "never-made");
      const ran = await omega(["code-worker", subcommand, "--provider", typo, "--task", "say hi", "--sandbox-root", fresh, "--json", "--no-memory"]);
      expect(ran).toEqual({ exit: 2, stdout: "", stderr: codeWorkerRefusal(typo), network: [] });
      // Refused as the command starts, before anything runs: the sandbox root is not even made.
      expect(existsSync(fresh)).toBe(false);
    },
    60_000
  );

  it.each(TYPOS)("code-worker chat --provider %s with no key: refused by name, not asked for OPENAI_API_KEY", async (typo) => {
    const ran = await omega(["code-worker", "chat", "--provider", typo, "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect(ran).toEqual({ exit: 2, stdout: "", stderr: codeWorkerRefusal(typo), network: [] });
  });

  it.each(TYPOS)("code-worker repl --provider %s: refused as it starts, before a task turn could run it as OpenAI", async (typo) => {
    vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
    const out: string[] = [];
    const err: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as typeof process.stderr.write;
    try {
      const stdin = new PassThrough();
      const running = codeWorkerCommand(["repl", "--provider", typo, "--sandbox-root", work, "--json", "--no-memory"], {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
        env: process.env,
        cwd: home
      });
      stdin.end("/fresh say hi\n/exit\n");
      const exit = await running.catch((caught: unknown) => `threw: ${(caught as Error).message}`);
      expect({ exit, stdout: out.join(""), stderr: err.join(""), network: [...attempts, ...received] })
        .toEqual({ exit: 2, stdout: "", stderr: codeWorkerRefusal(typo), network: [] });
    } finally {
      process.stderr.write = write;
    }
  }, 60_000);

  it.each(TYPOS)("codeWorkerProviderFromArgs refuses %s itself, for a caller that skips the command's check", async (typo) => {
    await expect(codeWorkerProviderFromArgs(["--provider", typo], { env: { OPENAI_API_KEY: STAND_IN_KEY } }))
      .rejects.toMatchObject({ name: "UnknownProviderNameError", exitCode: 2, message: codeWorkerRefusal(typo).trimEnd() });
    expect(attempts).toEqual([]);
  });

  it.each([
    { label: "an empty name", given: ["--provider", ""] },
    { label: "a flag where the name goes", given: ["--provider", "--json"] },
    { label: "--provider last, with no name", given: ["--provider"] }
  ])("code-worker chat and continue with $label, with OPENAI_API_KEY set: exit 2, nothing sent (at 77f9bab9b it ran as OpenAI)", async ({ given }) => {
    vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
    const fresh = path.join(home, "never-made");
    const seen: unknown[] = [];
    for (const subcommand of ["chat", "continue"]) {
      const ran = await omega(["code-worker", subcommand, "--task", "say hi", "--sandbox-root", fresh, "--no-memory", ...given]);
      seen.push({ subcommand, ...ran, sandboxRootMade: existsSync(fresh) });
    }
    expect(seen).toEqual(["chat", "continue"].map((subcommand) => ({
      subcommand, exit: 2, stdout: "", stderr: CODE_WORKER_BLANK_REFUSAL, network: [], sandboxRootMade: false
    })));
    await expect(codeWorkerProviderFromArgs([...given, "--model", "m"], { env: { OPENAI_API_KEY: STAND_IN_KEY } }))
      .rejects.toMatchObject({ name: "UnknownProviderNameError", exitCode: 2, message: CODE_WORKER_BLANK_REFUSAL.trimEnd() });
    expect(attempts).toEqual([]);
  }, 60_000);

  it("a name that is not shaped like one (a key pasted in its place) is not repeated", async () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const pasted = ["sk", "proj", Array.from({ length: 32 }, (_, index) => alphabet[(index * 7 + 3) % alphabet.length]).join("")].join("-");
    const ran = await omega(["code-worker", "chat", "--provider", pasted, "--task", "say hi", "--sandbox-root", work, "--json"]);
    expect(ran.exit).toBe(2);
    expect(ran.stderr).toBe(`omega code-worker has no provider: the --provider name given (not shown), so nothing was run. None of the known names is close. ${CODE_WORKER_KNOWN} ${CODE_WORKER_HINT}\n`);
    for (let index = 0; index + 6 <= pasted.length; index += 1) expect(ran.stderr).not.toContain(pasted.slice(index, index + 6));
  });

  it("control: echo in an undecided work folder runs reduced, says so once on stderr and sends no request", async () => {
    const echo = await omega(["code-worker", "chat", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect(echo.exit).toBe(0);
    expect(echo.stderr.split("\n").filter((line) => line.length > 0)).toEqual([
      expect.stringContaining("omega code-worker: this directory is running REDUCED (directory trust)")
    ]);
    expect(echo.stderr).toContain(`run \`omega permissions trust-directory trusted\` in ${work}`);
    expect(attempts).toEqual([]);
    expect(received).toEqual([]);
  }, 120_000);

  it("controls: every name omega code-worker lists still resolves, and none sends a request", async () => {
    // The operator trusted this work folder: in an undecided one echo runs reduced and says so on stderr.
    recordDirectoryTrustDecision({ workspaceRoot: work, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    const { CODE_WORKER_PROVIDER_NAMES } = await import("./code-worker-provider-names.js");
    expect(CODE_WORKER_PROVIDER_NAMES).toEqual(["echo", "claude-code", "anthropic", "openai", "openai-responses", "codex"]);
    for (const name of CODE_WORKER_PROVIDER_NAMES) {
      for (const subcommand of ["chat", "continue", "repl", "mailbox-run", "daemon"]) {
        expect(codeWorkerSubcommandArgumentProblem(subcommand, ["--provider", name, "--task", "t"]), `${subcommand} ${name}`).toBeUndefined();
      }
    }
    // Resolution, stopped before any request: each name the provider factory builds, with a stand-in key, and no --provider.
    const env = { OPENAI_API_KEY: STAND_IN_KEY, ANTHROPIC_API_KEY: STAND_IN_KEY };
    for (const name of ["echo", "anthropic", "openai", "openai-responses", "codex"]) {
      const provider = await codeWorkerProviderFromArgs(["--provider", name], { env });
      expect(typeof provider.generate, name).toBe("function");
    }
    expect(typeof (await codeWorkerProviderFromArgs([], { env })).generate).toBe("function");
    // End to end: echo runs offline; claude-code goes to the Claude Code route, which finds no `claude` on PATH.
    const echo = await omega(["code-worker", "chat", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect([echo.exit, echo.stderr]).toEqual([0, ""]);
    const route = await omega(["code-worker", "chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work]);
    expect(route.exit).toBe(1);
    expect(route.stderr).not.toContain("has no provider");
    expect(attempts).toEqual([]);
    expect(received).toEqual([]);
  }, 120_000);

  it("the names omega code-worker lists are the names its provider factory and the Claude Code route compare --provider with", () => {
    const setup = readFileSync(path.join(SRC, "code-worker-provider-setup.ts"), "utf8");
    const compared = new Set([...setup.matchAll(/providerFlag === "([a-z-]+)"/g)].map((match) => match[1]!));
    compared.add(/export const CLAUDE_CODE_PROVIDER = "([a-z-]+)"/.exec(readFileSync(path.join(SRC, "code-worker-claude-code-route.ts"), "utf8"))![1]!);
    expect([...compared].sort()).toEqual(["anthropic", "claude-code", "codex", "echo", "openai", "openai-responses"]);
  });
});

describe("lead ruling 273 (1): the other commands that take a provider name refuse an unknown one with exit code 2", () => {
  const CLI_KNOWN = `Known: echo, chat-completions, anthropic, vertex, ${CLI_VENDOR_PROVIDER_KINDS.join(", ")}.`;
  const CLI_CLOSEST: Record<(typeof TYPOS)[number], string> = { opneai: "Closest: openai.", antropic: "Closest: anthropic.", gemni: "Closest: gemini." };

  it.each(TYPOS)("omega worker and omega eval --provider %s (createProvider): exit 2, the closest names, nothing sent (at 416d6e089: exit 1, no names)", async (typo) => {
    writeFileSync(path.join(home, "agent.json"), JSON.stringify({ id: "a", name: "A", instructions: "be brief", model: "echo" }));
    writeFileSync(path.join(home, "suite.json"), JSON.stringify({ id: "s", cases: [{ id: "c1", input: "hi" }] }));
    for (const argv of [["worker", "--provider", typo, "--max-runs", "1"], ["eval", "--spec", "agent.json", "--suite", "suite.json", "--provider", typo]]) {
      const ran = await omega(argv);
      expect(ran, argv[0]).toEqual({
        exit: 2,
        stdout: "",
        stderr: `Unsupported provider: "${typo}" (--provider), so nothing was run. ${CLI_CLOSEST[typo]} ${CLI_KNOWN}\n`,
        network: []
      });
    }
  }, 60_000);

  it.each(TYPOS)("omega model smoke --provider %s: exit 2, every kind it builds, nothing sent (at 416d6e089: exit 1)", async (typo) => {
    const ran = await omega(["model", "smoke", "--provider", typo]);
    expect(ran).toEqual({
      exit: 2,
      stdout: "",
      stderr: `Unsupported model smoke provider: "${typo}", so nothing was run. None of the known names is close. ` +
        "Known: echo, chat-completions, chat-completions-compatible, responses, responses-compatible, structured-responses.\n",
      network: []
    });
  }, 60_000);

  it.each(TYPOS)("omega model smoke-suite with provider %s (--provider, the first argument, a suite file's check), with and without OMEGA_MODEL_API_KEY: exit 2 before any check runs, nothing sent or written (at 77f9bab9b: exit 0 'skipped' with no key, 1 with one)", async (typo) => {
    const refusal = `Unsupported model smoke provider: "${typo}", so nothing was run. None of the known names is close. ` +
      "Known: echo, chat-completions, chat-completions-compatible, responses, responses-compatible, structured-responses.\n";
    const endpoint = ["--base-url", `http://127.0.0.1:${port}/v1`, "--model", "m"];
    // The typo is the suite's second check: the first, an offline echo check, must not run either.
    writeFileSync(path.join(home, "suite.json"), JSON.stringify({ id: "s", checks: [{ id: "first", provider: "echo" }, { id: "second", provider: typo }] }));
    const rows = [["--provider", typo], [typo], ["--config", "suite.json"]];
    const seen: unknown[] = [];
    for (const key of [undefined, STAND_IN_KEY]) {
      vi.stubEnv("OMEGA_MODEL_API_KEY", key);
      for (const given of rows) {
        const ran = await omega(["model", "smoke-suite", ...given, ...endpoint, "--out", "out.json"]);
        seen.push({ row: `${given.join(" ")}, key ${key === undefined ? "unset" : "set"}`, ...ran, written: existsSync(path.join(home, "out.json")) });
        rmSync(path.join(home, "out.json"), { force: true });
      }
    }
    expect(seen).toEqual(seen.map((row) => ({ row: (row as { row: string }).row, exit: 2, stdout: "", stderr: refusal, network: [], written: false })));
  }, 60_000);

  it("controls: every kind the model smoke builds gets past smoke-suite's check, and a check of another kind is still a failed check", async () => {
    const { MODEL_SMOKE_PROVIDER_KINDS } = await import("./provider-name-refusal.js");
    for (const kind of MODEL_SMOKE_PROVIDER_KINDS) {
      // No key: an offline echo check passes, any other is skipped for the missing key (exit 0, a warning).
      const ran = await omega(["model", "smoke-suite", "--provider", kind, "--json"]);
      expect([ran.exit, ran.stderr], kind).toEqual([0, ""]);
      expect(JSON.parse(ran.stdout).summary.checks, kind).toBe(1);
    }
    // A check whose kind is not model_provider_smoke builds no provider: its provider name is not read, and it fails as before.
    writeFileSync(path.join(home, "suite.json"), JSON.stringify({ checks: [{ id: "other", kind: "not_a_smoke", provider: TYPOS[0] }] }));
    const other = await omega(["model", "smoke-suite", "--config", "suite.json", "--json"]);
    expect(other.exit).toBe(1);
    expect(other.stdout).toContain("Unsupported live proof suite check kind: not_a_smoke");
    expect(other.stderr).not.toContain("Unsupported model smoke provider");
    expect(attempts).toEqual([]);
    expect(received).toEqual([]);
  }, 60_000);

  it("controls: every kind createProvider and the model smoke build gets past the name, and none sends a request", async () => {
    const { createProvider } = await import("./cli-main.js");
    for (const kind of ["echo", "chat-completions", "anthropic", "vertex", ...CLI_VENDOR_PROVIDER_KINDS]) {
      let outcome: unknown;
      try {
        outcome = createProvider(["--provider", kind, "--model", "m", "--base-url", `http://127.0.0.1:${port}/v1`], { OMEGA_MODEL_API_KEY: STAND_IN_KEY });
      } catch (error) {
        outcome = error;
      }
      // Built, or refused for what it lacks (a key, a service account): never as a name it does not know.
      expect((outcome as Error).name, kind).not.toBe("UnknownProviderNameError");
      expect(String((outcome as Error).message ?? ""), kind).not.toContain("Unsupported provider");
    }
    const { MODEL_SMOKE_PROVIDER_KINDS } = await import("./provider-name-refusal.js");
    for (const kind of MODEL_SMOKE_PROVIDER_KINDS) {
      const ran = await omega(["model", "smoke", "--provider", kind, "--json"]);
      expect(ran.stderr, kind).not.toContain("Unsupported model smoke provider");
      expect(ran.exit, kind).not.toBe(2);
    }
    // The kinds the model smoke lists are the kinds modelSmokeProviderFromArgs compares with.
    const source = readFileSync(path.join(SRC, "model-command.ts"), "utf8");
    const body = source.slice(source.indexOf("function modelSmokeProviderFromArgs("), source.indexOf("function modelConformanceProviderFromArgs("));
    expect([...body.matchAll(/providerKind === "([a-z-]+)"/g)].map((match) => match[1]).sort()).toEqual([...MODEL_SMOKE_PROVIDER_KINDS].sort());
    expect(attempts).toEqual([]);
    expect(received).toEqual([]);
  }, 120_000);

  it.each(TYPOS)("omega chat --provider %s: exit 2, the --backend to use instead and the closest backends, nothing sent (at 416d6e089: exit 1, 'unknown flag')", async (typo) => {
    const closest = { opneai: "openai", antropic: "anthropic", gemni: "google" }[typo];
    for (const argv of [["chat", "--provider", typo, "--json", "say hi"], ["chat", `--provider=${typo}`, "say hi"]]) {
      const ran = await omega(argv);
      expect([ran.exit, ran.stderr, ran.network], argv.join(" ")).toEqual([2, "", []]);
      expect(ran.stdout).toBe(
        `omega chat did not start: it names the provider with --backend, not --provider, and has no backend "${typo}", so nothing was run. ` +
        `Closest: ${closest}. Known: ${chatProviderBackendChoices().join(", ")}.\n`
      );
    }
  }, 60_000);

  it("omega chat --provider <a backend it knows> names the --backend to give, exit 2; other unknown flags follow by position only", async () => {
    const known = await omega(["chat", "--provider", "anthropic", "say hi"]);
    expect([known.exit, known.stdout]).toEqual([2, "omega chat did not start: it names the provider with --backend, not --provider, so nothing was run. Start again with --backend anthropic.\n"]);
    const alias = await omega(["chat", "--provider", "gemini", "say hi"]);
    expect(alias.stdout).toContain("Start again with --backend google.");
    const more = await omega(["chat", "--provider", "openai", "--moodel", "x", "say hi"]);
    expect(more.exit).toBe(2);
    expect(more.stdout).toContain("Start again with --backend openai.\nomega chat did not start: it also does not take an unrecognised option (argument 3).\nSupported flags: --");
    expect(more.stdout).not.toContain("moodel");
    const two = await omega(["chat", "--provider=openai", "--json", "--moodel=x", "--zz", "say hi"]);
    expect([two.exit, two.stdout.split("\n")[1]]).toEqual([2, "omega chat did not start: it also does not take an unrecognised option (argument 3), an unrecognised option (argument 4)."]);
    expect(two.stdout).not.toMatch(/moodel|--zz/);
    // Without --provider, an unknown flag is refused as before, with exit code 1.
    const other = await omega(["chat", "--moodel", "x", "say hi"]);
    expect([other.exit, other.stdout.split("\n")[0]]).toEqual([1, "omega chat did not start: unknown flag --moodel."]);
    expect(attempts).toEqual([]);
  }, 60_000);

  it.each(TYPOS)("a one-shot omega chat whose backend %s it does not know: exit 2, the closest backend, nothing sent (at 416d6e089: exit 1)", async (typo) => {
    const closest = { opneai: "openai", antropic: "anthropic", gemni: "google" }[typo];
    const flag = await omega(["chat", "--backend", typo, "say hi"]);
    expect([flag.exit, flag.network]).toEqual([2, []]);
    expect(flag.stdout).toContain(`Omega can't chat yet: no backend named "${typo}"`);
    expect(flag.stdout).toContain(`start again with --backend ${closest}   (closest match)`);
    const json = await omega(["chat", "--backend", typo, "--json", "say hi"]);
    expect([json.exit, json.network]).toEqual([2, []]);
    // The same name saved as the backend in the project's or the user's config.
    for (const file of [path.join(home, ".omega", "chat.config.json"), path.join(home, ".omega", "config.json")]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ backend: typo }));
      const saved = await omega(["chat", "say hi"]);
      expect([saved.exit, saved.network], file).toEqual([2, []]);
      expect(saved.stdout, file).toContain(`no backend named "${typo}"`);
      rmSync(file);
    }
  }, 60_000);

  it("a custom provider whose kind the providers file gets wrong is not a backend: --backend <its id> is refused, exit 2, nothing sent", async () => {
    mkdirSync(path.join(home, ".omega"), { recursive: true });
    writeFileSync(path.join(home, ".omega", "providers.json"), JSON.stringify({
      providers: [{ id: "team-llm", kind: "opneai-compatible", baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: "TEAM_KEY", defaultModel: "m" }]
    }));
    vi.stubEnv("TEAM_KEY", STAND_IN_KEY);
    const ran = await omega(["chat", "--backend", "team-llm", "say hi"]);
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(ran.stdout).toContain('Omega can\'t chat yet: no backend named "team-llm"');
    expect(received).toEqual([]);
  }, 60_000);

  it("controls: every backend the chat lists resolves past its name (to a provider, or to a missing credential), and none sends a request", async () => {
    for (const backend of chatProviderCatalog().flatMap((entry) => [entry.backend, ...entry.aliases])) {
      const resolution = await resolveChatBackend({ env: { HOME: home, OMEGA_HOME: path.join(home, ".omega") } }, ["--backend", backend]);
      expect(resolution.ok ? "resolved" : resolution.message, backend).not.toMatch(/unknown custom provider/i);
    }
    const echo = await omega(["chat", "--backend", "echo", "--json", "say hi"]);
    expect(echo.exit).toBe(0);
    // Ollama and LM Studio on this machine are asked which models they have; no other address is contacted.
    expect(attempts.filter((entry) => !["connect localhost:11434", "connect localhost:1234", "received a connection"].includes(entry))).toEqual([]);
    expect(received.filter((entry) => !JSON.stringify(entry).match(/\/api\/tags|\/v1\/models/u))).toEqual([]);
  }, 120_000);
});

describe("the closest names", () => {
  it("are the names within a typo (1 edit up to 4 letters, 2 beyond; a swapped pair is 1), nearest first, at most 3", async () => {
    const { closestProviderNames } = await import("./provider-name-refusal.js");
    const names = (list: readonly string[]) => list.map((name) => ({ name }));
    expect(closestProviderNames("opneai", names(["echo", "openai", "openai-responses"]))).toEqual(["openai"]);
    expect(closestProviderNames("OpenAI", names(["openai"]))).toEqual(["openai"]);
    expect(closestProviderNames("gemni", [{ name: "google", aliases: ["gemini"] }, { name: "groq" }])).toEqual(["google"]);
    expect(closestProviderNames("gork", names(["groq", "grok", "xai"]))).toEqual(["grok"]);
    expect(closestProviderNames("ecko", names(["echo", "eco", "ech", "echos"]))).toEqual(["echo", "eco"]);
    expect(closestProviderNames("bedrok", names(["a-bedrock", "bedrock", "bedrocks", "bedrockk", "bedrockkk"]))).toEqual(["bedrock", "bedrocks", "bedrockk"]);
    expect(closestProviderNames("", names(["echo"]))).toEqual([]);
    expect(closestProviderNames("zzzzzz", names(["echo", "openai"]))).toEqual([]);
  });
});

describe("names and keys", () => {
  it("shows the names people give providers", () => {
    const names = [...chatProviderBackendChoices(), "CliProxy", "LiteLLMProxy", "OpenAI-Gateway", "Corporate-OpenAI-Gateway", "openRouterApiKey", "qwen2.5-coder-32b-instruct", "Llama-3.1-70B-Instruct", "my-gateway-2"];
    expect(names.filter((name) => shownProviderName(name, []) !== name)).toEqual([]);
  });

  it("shows no value that starts as a key does, in any case, and none with capitals mixed at random", () => {
    const run = ["OAHkquXV", "SSMHVhGh", "xrCpjyUv"].join("");
    const starts = ["glpat-", "sk_", "up_", ["sk", "live", ""].join("_"), ["pk", "live", ""].join("_"), "hf_", ["AI", "za"].join(""), "eyJ", "xoxb-"];
    const keys = [run, `${run.slice(0, 9)}-${run.slice(9, 20)}`, ["AK", "IA", "QWERTYUIOPASDFGH"].join(""), ...starts.map((start) => `${start}${run}`)];
    expect(keys.flatMap((key) => [key, ...(key.startsWith(run.slice(0, 9)) ? [] : [key.toLowerCase()])]).filter((key) => shownProviderName(key, []) !== undefined)).toEqual([]);
  });
});

describe("a name that is a key without the look of one", () => {
  afterEach(() => void vi.unstubAllEnvs());

  it("is not shown when Omega has it saved or finds it in a variable for a key", () => {
    const known = [{ name: "openai" }];
    for (const key of ["plain-words-only", "acmeproxy"]) {
      vi.stubEnv("ACME_KEY", "");
      expect(shownProviderName(key, known)).toBe(key);
      vi.stubEnv("ACME_KEY", key);
      expect(shownProviderName(key, known)).toBeUndefined();
      expect(shownProviderName(key.slice(0, 8), known)).toBeUndefined();
      expect(shownProviderName(`${key}-x`, known)).toBeUndefined();
      expect(shownProviderName(key.toUpperCase(), known)).toBeUndefined();
      vi.stubEnv("ACME_KEY", key.toUpperCase());
      expect(shownProviderName(key, known)).toBeUndefined();
    }
    const home = mkdtempSync(path.join(tmpdir(), "omega-refused-name-"));
    try {
      vi.stubEnv("ACME_KEY", "");
      vi.stubEnv("OMEGA_HOME", home);
      const saved = { version: 1, defaultVendor: "openai", credentials: { openai: { vendor: "openai", authMode: "apiKey", secret: "saved-words-only" } } };
      writeFileSync(path.join(home, "connect.json"), JSON.stringify(saved), { mode: 0o600 });
      expect(shownProviderName("saved-words-only", known)).toBeUndefined();
      expect(shownProviderName("another-provider", known)).toBe("another-provider");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
