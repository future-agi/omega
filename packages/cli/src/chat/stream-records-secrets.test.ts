/** The rows that a chat without the full screen prints for a tool call show no secret, and a row without one is not changed. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { handleStreamRender, renderToolResultCard, toolResultForStdout } from "./stream-records.js";

// Made up, and put together here so that no whole key stands in the file.
const ANTHROPIC = ["sk", "ant", `api03-${"Ab1".repeat(12)}`].join("-");
const OPENAI = ["sk", "proj", "Zx9".repeat(10)].join("-");
const GITHUB = ["ghp", "a1B2".repeat(9)].join("_");
const AWS_ID = ["AKIA", "ABCDEFGH12345678"].join("");
const AWS = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");
const BEARER = "abc.def-123456";
const PASSWORD = "Hunter2pass";
const SECRETS = [ANTHROPIC, OPENAI, GITHUB, AWS_ID, AWS, BEARER, PASSWORD];

const WITH_A_SECRET = [
  `ANTHROPIC_API_KEY=${ANTHROPIC} node app.mjs`,
  `OPENAI_API_KEY='${OPENAI}' npm test`,
  `curl -H "x-api-key: ${ANTHROPIC}" https://h.test`,
  `curl -H "Authorization: Bearer ${BEARER}" https://h.test`,
  `git clone https://${GITHUB}@github.com/a/b.git`,
  `git push https://me:${PASSWORD}@h.test/a.git`,
  `redis-cli -u redis://:${PASSWORD}@db.test`,
  `AWS_ACCESS_KEY_ID=${AWS_ID} AWS_SECRET_ACCESS_KEY=${AWS} aws s3 ls`,
  `mysql --password=${PASSWORD} db`,
  `mysql --password ${PASSWORD} db`,
  `echo ${GITHUB} | gh auth login --with-token`,
];
const WITHOUT_A_SECRET = [
  'grep -rn "token: string" src',
  "password: string;",
  "const token = await getToken();",
  "const password = process.env.PASSWORD;",
  "node cli.mjs --max-tokens 4096 --token string",
  "export TOKEN=$MY_TOKEN && echo $OPENAI_API_KEY",
  'curl -H "Authorization: Bearer $TOKEN" https://h.test',
  "psql postgres://$USER:$PASS@db.test/x or postgres://me:<password>@db.test/x",
  "redis-cli -u redis://:$PASS@db.test",
  "mycli --password-file ./keys/1.txt --token ./t1",
  "docker build --secret id=npm1,src=.npmrc .",
  "cat /home/me/.ssh/id_ed25519.pub /Users/me/.aws/config",
  "git clone git@github.com:a/b.git",
  "* token: the token to use, Authorization: required",
  "token = undefined, secrets: inherit, tokens: 1200",
  "pip install sk-video scikit-learn==1.4.2",
];

const call = (name: string, args: JsonObject): ToolCall => ({
  id: "call-1",
  name,
  arguments: args,
});
/** What `-p` and a pipe print for a call, or with `person` the chat at a terminal. */
function title(toolCall: ToolCall, person = false): string {
  let out = "";
  const stdout = { write: (text: string) => ((out += text), true) };
  handleStreamRender(
    { kind: "model.stream.tool_call", toolCall },
    { stdout },
    () => {},
    false,
    false,
    person,
  );
  return out;
}
const result = (name: string, content: JsonValue, error?: string) => ({
  id: "call-1",
  name,
  ok: error === undefined,
  content,
  ...(error === undefined ? {} : { error }),
});
const PLACES: [string, (text: string) => string][] = [
  ["the command of a shell call", (text) => title(call("shell", { command: text }))],
  [
    "the arguments of a command",
    (text) => title(call("terminal_exec", { command: "env", args: text.split(" ") })),
  ],
  ["a path", (text) => title(call("file_read", { path: text }))],
  ["a search", (text) => title(call("grep", { pattern: text, path: "src" }))],
  ["a delegated task", (text) => title(call("delegate_to_society", { task: text }))],
  ["the call as a person sees it", (text) => title(call("shell", { command: text }), true)],
  [
    "the output of a command",
    (text) => renderToolResultCard(result("shell", { exitCode: 0, stdout: text, stderr: text })),
  ],
  ["an error", (text) => renderToolResultCard(result("shell", {}, `Declined: ${text}`))],
  [
    "an error as a person sees it",
    (text) => renderToolResultCard(result("shell", {}, text), { person: true }),
  ],
  [
    "the summary of a delegated task",
    (text) => renderToolResultCard(result("delegate_to_society", { summary: text })),
  ],
  [
    "the task of a team member",
    (text) => renderToolResultCard(result("society:shell", { tool: "shell", objective: text })),
  ],
];

describe("a row for a tool call without the full screen", () => {
  it.each(PLACES)("shows no secret in %s, however far it is cut", (_place, show) => {
    for (const line of WITH_A_SECRET) {
      for (let before = 0; before <= 120; before += 8) {
        const shown = show(`${"x ".repeat(before / 2)}${line}`);
        for (const secret of SECRETS)
          if (line.includes(secret)) expect(shown, line).not.toContain(secret.slice(0, 10));
      }
    }
  });

  it("keeps every character of a line without a secret", () => {
    const kept = (text: string, width: number) =>
      text.length <= width ? text : `${text.slice(0, width - 1)}…`;
    expect(WITHOUT_A_SECRET.map((line) => title(call("shell", { command: line })))).toEqual(
      WITHOUT_A_SECRET.map((line) => `\n  ┌─ run · high ── ${kept(`$ ${line}`, 79)} ─┐\n`),
    );
    const outputs = WITHOUT_A_SECRET.map(
      (line) => renderToolResultCard(result("shell", { exitCode: 0, stdout: line })).split("\n")[1],
    );
    expect(outputs).toEqual(WITHOUT_A_SECRET.map((line) => `  │ ${kept(`out: ${line}`, 96)}`));
  });

  it("masks a secret that goes over several lines, and what a refusal says to a script", () => {
    const key = [
      "-----BEGIN",
      "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIBAQC7\n-----END",
      "PRIVATE KEY-----",
    ].join(" ");
    expect(renderToolResultCard(result("shell", { exitCode: 0, stdout: key }))).not.toContain(
      "MIIEvQ",
    );
    let err = "";
    const io = {
      stdout: { write: () => true },
      stderr: { write: (text: string) => ((err += text), true) },
    };
    const refused = result(
      "shell",
      {},
      `Declined.\n${`To allow it: omega permissions allow 'shell:curl -H "x-api-key: ${ANTHROPIC}"'`}`,
    );
    const shown = renderToolResultCard(toolResultForStdout(io, refused, false));
    expect(`${shown}${err}`).not.toContain(ANTHROPIC.slice(0, 12));
  });
});

/** Asks for one command, then answers. */
class OneCommandProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly command: string) {}
  private response(request: ModelRequest): ModelResponse {
    const asked = request.tools.some(({ name }) => name === "shell");
    const isDone = request.messages.some(({ role }) => role === "tool");
    return asked && !isDone
      ? { content: "", toolCalls: [call("shell", { command: this.command })] }
      : { content: "done" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "") yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("a chat whose command holds a key", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-tool-rows-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }));

  async function chat(command: string, args: string[], typed: string[]): Promise<string> {
    let shown = "";
    const print = { write: (text: string) => ((shown += text), true) } as never;
    await chatCommand(["--model", "fixture", "--trust-directory", "trusted", ...args], {
      workspace: root,
      provider: new OneCommandProvider(command),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env: { PATH: process.env.PATH ?? "", HOME: root, OMEGA_HOME: root, OMEGA_TELEMETRY: "0" },
      isTty: false,
      stdout: print,
      stderr: print,
      stdin: (async function* () {
        for (const line of typed) yield `${line}\n`;
      })() as never,
    });
    return shown;
  }
  const ways: [string, string[], string[]][] = [
    ["-p", ["-p", "go"], []],
    ["piped input", [], ["go"]],
    ["the line chat", ["--no-tui"], ["go", "/exit"]],
  ];

  it.each(ways)(
    "with %s prints it neither for the call nor for the result, refused or run",
    async (_way, args, typed) => {
      const command = `ANTHROPIC_API_KEY=${ANTHROPIC} node -e "console.log('bad key', process.env.ANTHROPIC_API_KEY)"`;
      for (const access of [[], ["--dangerously-allow-all-tools"]]) {
        const shown = await chat(command, [...access, ...args], typed);
        expect(shown).toContain("┌─ run · high ── $ ANTHROPIC_API_KEY=[REDACTED:");
        expect(shown).toContain(access.length === 0 ? "shell failed: " : "out: bad key [REDACTED:");
        expect(shown).not.toContain(ANTHROPIC.slice(0, 12));
      }
    },
    60_000,
  );
});
