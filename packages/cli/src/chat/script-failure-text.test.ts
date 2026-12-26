/**
 * What 1.9.0 printed for a failed `-p` run, recorded from its own code: one message of each kind. Scripts read these lines
 * from stdout. When a row goes red, repair the code and leave the row: a better text belongs on stderr or at a terminal.
 */
import { describe, expect, it } from "vitest";
import { createCopilotOAuthFetch } from "../connect/copilot-token-exchange.js";
import { renderFailedTurnOutput } from "./turn-output.js";

const KEY = `sk-ant-api03-${"Ab1".repeat(30)}`;

interface Recorded {
  readonly name: string;
  readonly message: string;
  readonly backend?: string;
  readonly signIn?: string;
  readonly detail: string;
  readonly fix: string;
}

const RECORDED: readonly Recorded[] = [
  {
    name: "a refused key, with a stored sign-in",
    message: 'Model provider m1 failed: 401 {"error":{"message":"bad key"}}',
    backend: "openai",
    signIn: "omega login openai --oauth",
    detail: "401 bad key",
    fix: "openai refused the key. Store a working one with `omega login openai --api-key` (or set OPENAI_API_KEY), then run this command again.",
  },
  {
    name: "a refused key",
    message: 'Model provider m1 failed: 401 {"error":{"message":"bad key"}}',
    backend: "anthropic",
    detail: "401 bad key",
    fix: "anthropic refused the key. Store a working one with `omega login anthropic --api-key` (or set ANTHROPIC_API_KEY), then run this command again.",
  },
  {
    name: "a refused service account",
    message: 'Model provider m1 failed: 401 {"error":{"message":"bad key"}}',
    backend: "vertex",
    detail: "401 bad key",
    fix: "vertex refused the credential. Point GOOGLE_APPLICATION_CREDENTIALS at a service-account key file that can use this model, then run this command again.",
  },
  {
    name: "a refused credential, no backend named",
    message: 'Model provider m1 failed: 401 {"error":{"message":"bad key"}}',
    detail: "401 bad key",
    fix: "the model backend refused the credential. Fix it, then run this command again.",
  },
  {
    name: '"incorrect api key provided" without a 401',
    message: "incorrect api key provided",
    backend: "openai",
    detail: "incorrect api key provided",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: '"incorrect api key provided" with a 400',
    message: 'Model provider m1 failed: 400 {"error":{"message":"Incorrect API key provided"}}',
    backend: "openai",
    detail: "400 Incorrect API key provided",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "accounts signed out",
    message: "These accounts were signed out or removed",
    backend: "openai",
    detail: "These accounts were signed out or removed",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a sign-in that ran out",
    message: "OAuth session was replaced: token expired",
    backend: "anthropic",
    detail: "OAuth session was replaced: token expired",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a web page as the reply",
    message: "Model provider m1 failed: 502 <!DOCTYPE html><html><title>Bad gateway</title></html>",
    detail: "502 <!DOCTYPE html><html><title>Bad gateway</title></html>",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a web page with a 503",
    message: "Model provider m1 failed: 503 <html><body>Busy</body></html>",
    backend: "openrouter",
    detail: "503 <html><body>Busy</body></html>",
    fix: "openrouter is rate-limiting or overloaded. Wait a minute, then run this command again.",
  },
  {
    name: "an error body in a list",
    message: 'Model provider m1 failed: 400 [{"error":{"message":"nope"}}]',
    detail: '400 [{"error":{"message":"nope"}}]',
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "text after the JSON body",
    message: 'Model provider m1 failed: 400 {"error":{"message":"nope"}} Request id 12',
    detail: '400 {"error":{"message":"nope"}} Request id 12',
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: 'a body with a "detail"',
    message: 'Model provider m1 failed: 400 {"detail":"bad thing"}',
    detail: '400 {"detail":"bad thing"}',
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a body with a text as its error",
    message: 'Model provider m1 failed: 400 {"error":"nope"}',
    detail: "400 nope",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "an empty reply",
    message: "Model provider m1 failed: ",
    detail: "the provider returned an empty error",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a model that was taken away",
    message: 'Model provider m1 failed: 400 {"error":{"message":"model has been decommissioned"}}',
    detail: "400 model has been decommissioned",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a model that reached its end of life",
    message: 'Model provider m1 failed: 410 {"error":{"message":"reached its end of life"}}',
    detail: "410 reached its end of life",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a model that does not exist",
    message: 'Model provider m1 failed: 404 {"error":{"message":"The model `m1` does not exist"}}',
    backend: "openai",
    detail: "404 The model `m1` does not exist",
    fix: 'openai has no model named "m1". `omega models` lists the model ids this install knows; run this command again with one of them.',
  },
  {
    name: "a model Ollama does not have",
    message: 'Model provider m1 failed: 404 {"error":{"message":"model \'m1\' not found"}}',
    backend: "ollama",
    detail: "404 model 'm1' not found",
    fix: 'Ollama has no model named "m1". Download it with `ollama pull m1`, or pick one that `ollama list` shows, then run this command again.',
  },
  {
    name: "a model the account cannot use",
    message:
      'Model provider m1 failed: 400 {"error":{"message":"The \'m1\' model is not supported when using this account"}}',
    backend: "openai",
    detail: "400 The 'm1' model is not supported when using this account",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "such a model behind a 503",
    message: 'Model provider m1 failed: 503 {"error":{"message":"not entitled to m1"}}',
    backend: "openai",
    detail: "503 not entitled to m1",
    fix: "openai is rate-limiting or overloaded. Wait a minute, then run this command again.",
  },
  {
    name: "a refused tool call",
    message:
      'Model provider m1 failed: 404 {"error":{"message":"No endpoints found that support tool use"}}',
    backend: "openrouter",
    detail: "404 No endpoints found that support tool use",
    fix: 'openrouter has no model named "m1". `omega models` lists the model ids this install knows; run this command again with one of them.',
  },
  {
    name: "a model without tools",
    message: 'Model provider m1 failed: 400 {"error":{"message":"m1 does not support tools"}}',
    backend: "ollama",
    detail: "400 m1 does not support tools",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a server that has tool calls off",
    message: "tool calls are disabled; start with --jinja",
    detail: "tool calls are disabled; start with --jinja",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a refused parameter",
    message:
      'Model provider m1 failed: 400 {"error":{"message":"unknown parameter: \'temperature\'"}}',
    detail: "400 unknown parameter: 'temperature'",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a forbidden model",
    message: 'Model provider m1 failed: 403 {"error":{"message":"forbidden"}}',
    backend: "openai",
    detail: "403 forbidden",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a status in quoted text",
    message: 'The user said "401 unauthorized" in a quote',
    detail: 'The user said "401 unauthorized" in a quote',
    fix: "the model backend refused the credential. Fix it, then run this command again.",
  },
  {
    name: "a rate limit",
    message: 'Model provider m1 failed: 429 {"error":{"message":"slow"}}',
    backend: "openai",
    detail: "429 slow",
    fix: "openai is rate-limiting or overloaded. Wait a minute, then run this command again.",
  },
  {
    name: "an overloaded provider",
    message: "529 overloaded",
    backend: "anthropic",
    detail: "529 overloaded",
    fix: "anthropic is rate-limiting or overloaded. Wait a minute, then run this command again.",
  },
  {
    name: "an account without credit",
    message: 'Model provider m1 failed: 400 {"error":{"message":"Your credit balance is too low"}}',
    backend: "anthropic",
    detail: "400 Your credit balance is too low",
    fix: "The anthropic account is out of credit or quota. Add credit with the provider, then run this command again.",
  },
  {
    name: "an empty balance",
    message: 'Model provider m1 failed: 400 {"error":{"message":"Insufficient balance"}}',
    detail: "400 Insufficient balance",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a quota for the day",
    message:
      'Model provider m1 failed: 429 {"error":{"message":"You exceeded your current quota"}}',
    backend: "gemini",
    detail: "429 You exceeded your current quota",
    fix: "The google account is out of credit or quota. Add credit with the provider, then run this command again.",
  },
  {
    name: "a refused connection",
    message: "fetch failed",
    backend: "openai",
    detail: "fetch failed",
    fix: "Omega could not reach openai. Check the network connection, then run this command again.",
  },
  {
    name: "a refused connection to Ollama",
    message: "fetch failed",
    backend: "ollama",
    detail: "fetch failed",
    fix: "Omega could not reach the ollama server. Start it (`ollama serve`), or point OLLAMA_HOST at it, then run this command again.",
  },
  {
    name: "a connection that was reset",
    message: "read ECONNRESET",
    backend: "anthropic",
    detail: "read ECONNRESET",
    fix: "Omega could not reach anthropic. Check the network connection, then run this command again.",
  },
  {
    name: "a stream that broke off",
    message:
      "Model provider m1 stream interrupted after 1 event(s) (168 bytes) (chat.completions).",
    detail: "Model provider m1 stream interrupted after 1 event(s) (168 bytes) (chat.completions).",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a stream that went silent",
    message: "stream stalled for 60s",
    detail: "stream stalled for 60s",
    fix: "Omega could not reach the model backend. Check the network connection, then run this command again.",
  },
  {
    name: "a certificate that ran out",
    message: "certificate has expired",
    detail: "certificate has expired",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a fault at the provider",
    message: 'Model provider m1 failed: 500 {"error":{"message":"internal server error"}}',
    backend: "openai",
    detail: "500 internal server error",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a prompt that is too long",
    message:
      'Model provider m1 failed: 400 {"error":{"message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
    backend: "anthropic",
    detail: "400 prompt is too long: 210000 tokens > 200000 maximum",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "an empty answer",
    message: "The model returned no user-visible content",
    detail: "The model returned no user-visible content",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "text on several lines",
    message: "line one\nline two\n  at stack (file.ts:1)",
    detail: "line one line two at stack (file.ts:1)",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a reply longer than 300 characters",
    message: `Model provider m1 failed: 400 ${"x".repeat(400)}`,
    detail:
      "400 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx…",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a key in the reply",
    message: `Model provider m1 failed: 400 {"error":{"message":"key ${KEY} rejected"}}`,
    detail: "400 key [redacted-key] rejected",
    fix: "Fix the cause above, then run this command again.",
  },
  {
    name: "a key in a reply that is no JSON",
    message: `Model provider m1 failed: 400 key ${KEY} rejected`,
    detail: "400 key [redacted-key] rejected",
    fix: "Fix the cause above, then run this command again.",
  },
];

function fail({ message, backend, signIn }: Recorded, terminal: boolean) {
  const text = { stdout: "", stderr: "" };
  renderFailedTurnOutput({
    io: {
      stdout: { isTTY: terminal, write: (chunk: string) => ((text.stdout += chunk), true) },
      stderr: { write: (chunk: string) => ((text.stderr += chunk), true) },
      color: false,
      oneShot: true,
    },
    json: false,
    turn: 1,
    line: "do the task",
    message,
    oneShot: {
      model: "m1",
      ...(backend === undefined ? {} : { backend }),
      ...(signIn === undefined ? {} : { signIn }),
    },
  } as never);
  return text;
}

describe("a failed -p run on a script's stdout", () => {
  it.each(RECORDED)("$name: what 1.9.0 printed", (row) => {
    const { stdout, stderr } = fail(row, false);
    expect(stdout).toBe(
      `\n  ✗ The message failed: ${row.detail}\n  Fix: ${row.fix}\n  The message was not saved.\n`,
    );
    expect(stdout + stderr).not.toContain("Ab1Ab1");
  });

  it("names no home folder, and says the reason once", () => {
    const row = {
      name: "",
      message:
        'Model provider m1 failed: 400 {"error":{"message":"cannot read /home/operator/app/ca.pem"}}',
      detail: "",
      fix: "",
    };
    expect(fail(row, false)).toEqual({
      stdout:
        "\n  ✗ The message failed: 400 cannot read ~/app/ca.pem\n  Fix: Fix the cause above, then run this command again.\n  The message was not saved.\n",
      stderr: "",
    });
  });

  it("reads any long error text without a wait", () => {
    const words = "500 { ".repeat(30_000);
    for (const [end, shown] of [
      ["", "500 { 500 {"],
      ["}", "500 { 500 {"],
      [' 400 {"error":{"message":"nope"}} \n', "500 { 500 {"],
    ] as const) {
      const row = {
        name: "",
        message: `Model provider m1 failed: ${words}${end}`,
        detail: "",
        fix: "",
      };
      const before = process.cpuUsage();
      const { stdout } = fail(row, false);
      const used = process.cpuUsage(before);
      expect(stdout.startsWith(`\n  ✗ The message failed: ${shown}`)).toBe(true);
      expect((used.user + used.system) / 1000).toBeLessThan(1_500);
    }
  });

  it("reads a reply that ends with white space as 1.9.0 did", () => {
    const row = {
      name: "",
      message: 'Model provider m1 failed: 400 {"error":{"message":"nope"}} \r\n\t\u00a0',
      detail: "",
      fix: "",
    };
    expect(fail(row, false).stdout).toContain("✗ The message failed: 400 nope\n");
  });

  it.each([
    ["a refused key, with a stored sign-in", "Sign in again with `omega login openai --oauth`"],
    ["a web page as the reply", "502 with a web page in place of an answer"],
    ["an error body in a list", "400 nope"],
    ["a model without tools", "ollama pull qwen3:4b"],
  ])("%s: the better words are on stderr, and at a terminal on screen", (name, better) => {
    const row = RECORDED.find((one) => one.name === name)!;
    expect(fail(row, false).stderr).toContain(better);
    expect(fail(row, true)).toEqual({ stdout: expect.stringContaining(better), stderr: "" });
  });
});

describe("a failed -p run with --json", () => {
  const AGAIN = "then run this command again.";
  const run = (message: string, backend: string) => {
    const text = { stdout: "", stderr: "" };
    renderFailedTurnOutput({
      io: {
        stdout: { isTTY: false, write: (chunk: string) => ((text.stdout += chunk), true) },
        stderr: { write: (chunk: string) => ((text.stderr += chunk), true) },
        color: false,
        oneShot: true,
      },
      json: true,
      turn: 1,
      line: "do the task",
      message,
      oneShot: { model: "m1", backend },
    } as never);
    const { recovery } = JSON.parse(text.stdout) as {
      recovery: { cause: { kind: string }; fix: string; next: string[] };
    };
    return { kind: recovery.cause.kind, fix: recovery.fix, next: recovery.next, stderr: text.stderr };
  };
  const CASES = [
    {
      name: "a used-up plan",
      backend: "openai",
      message:
        'Model provider m1 failed: 429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}',
      kind: "quota",
      fix: `The openai account is out of credit or quota. Add credit with the provider, ${AGAIN}`,
      next: [],
      better: "Wait until it resets",
    },
    {
      name: "a 403 without a reason",
      backend: "doubleword",
      message: "Model provider m1 failed: 403 Forbidden",
      kind: "other",
      fix: `doubleword does not let this account use "m1". Allow it in the account, or choose another model with --model, ${AGAIN}`,
      next: [],
      better: "doubleword gives no reason.",
    },
    {
      name: "a GitHub account without Copilot",
      backend: "github-copilot",
      message: "GitHub gives this account no access to Copilot (403 at /copilot_internal/v2/token).",
      kind: "other",
      fix: `Fix the cause above, ${AGAIN}`,
      next: [],
      better: "Start a Copilot plan",
    },
    {
      name: "a token that Copilot does not take",
      backend: "github-copilot",
      message: "Model provider m1 failed: 400 bad request: Authorization header is badly formatted",
      kind: "other",
      fix: `Fix the cause above, ${AGAIN}`,
      next: [],
      better: "omega login github-copilot --oauth",
    },
    {
      name: "a Copilot token that is refused",
      backend: "github-copilot",
      message: "Model provider m1 failed: 401 Unauthorized",
      kind: "credential",
      fix: `github-copilot refused the key. Store a working one with \`omega login github-copilot --api-key\` (or set GITHUB_TOKEN), ${AGAIN}`,
      next: ["omega login github-copilot --api-key"],
      better: "omega login github-copilot --oauth",
    },
  ];
  it.each(CASES)("keeps the cause and the fix in the record: $name", ({ message, backend, kind, fix, next }) => {
    const { stderr: _, ...record } = run(message, backend);
    expect(record).toEqual({ kind, fix, next });
  });
  it.each(CASES)("says the better fix on stderr: $name", ({ message, backend, better }) => {
    expect(run(message, backend).stderr).toContain(better);
  });
  it("adds nothing to stderr when the fix is the same", () => {
    expect(run("Model provider m1 failed: 429 rate limit", "openai").stderr).toBe("");
  });
});

describe("a GitHub sign-in that Copilot refuses, for a script", () => {
  const IN_190 =
    "Failed to exchange the GitHub OAuth token for a GitHub Copilot API token at /copilot_internal/v2/token. Check that this GitHub account has a Copilot subscription, or run `omega login github-copilot --oauth` again.";
  const REFUSALS: { status: number; headers: Record<string, string>; cause: string }[] = [
    { status: 401, headers: {}, cause: "GitHub no longer accepts this sign-in" },
    { status: 403, headers: {}, cause: "GitHub gives this account no access to Copilot" },
    { status: 403, headers: { "retry-after": "60" }, cause: "GitHub's rate limit is reached" },
  ];
  const refusal = async ({ status, headers }: (typeof REFUSALS)[number]) => {
    const send = createCopilotOAuthFetch({
      tokenManager: { getToken: () => "stand-in", ensureFresh: async () => {}, refreshOnUnauthorized: async () => false },
      baseFetch: (async () => new Response("{}", { status, headers })) as typeof fetch,
      compatBaseUrl: "https://api.githubcopilot.com",
      env: {},
    });
    return await send("https://api.githubcopilot.com/chat/completions").then(
      () => "answered",
      (error: Error) => error.message,
    );
  };
  const show = (message: string, input: { json: boolean; oneShot: boolean }) => {
    const text = { stdout: "", stderr: "" };
    renderFailedTurnOutput({
      io: {
        stdout: { isTTY: false, write: (chunk: string) => ((text.stdout += chunk), true) },
        stderr: { write: (chunk: string) => ((text.stderr += chunk), true) },
        color: false,
        oneShot: input.oneShot,
      },
      json: input.json,
      turn: 1,
      line: "do the task",
      message,
      ...(input.oneShot ? { oneShot: { model: "m1", backend: "github-copilot" } } : {}),
    } as never);
    return text;
  };
  it.each(REFUSALS)("keeps the sentence of 1.9.0 on stdout and names the cause on stderr: $status $cause", async (refused) => {
    const message = await refusal(refused);
    expect(message).toContain(refused.cause);
    const plain = show(message, { json: false, oneShot: true });
    expect(plain.stdout).toContain(`  \u2717 The message failed: ${IN_190}\n  Fix: Fix the cause above, then run this command again.\n`);
    expect(plain.stderr).toContain(`Cause: ${refused.cause}`);
    const json = show(message, { json: true, oneShot: true });
    const record = JSON.parse(json.stdout) as { error: string; recovery: { cause: { kind: string; detail: string }; fix: string; next: string[] } };
    expect(record.error).toBe(IN_190);
    expect(record.recovery.cause).toEqual({ kind: "other", detail: IN_190 });
    expect(record.recovery.fix).toBe("Fix the cause above, then run this command again.");
    expect(json.stderr).toContain(`Cause: ${refused.cause}`);
    const piped = JSON.parse(show(message, { json: true, oneShot: false }).stdout) as { error: string; recovery: { failure: { detail: string } } };
    expect(piped.error).toBe(IN_190);
    expect(piped.recovery.failure.detail).toContain("Failed to exchange the GitHub OAuth token");
  });
});
