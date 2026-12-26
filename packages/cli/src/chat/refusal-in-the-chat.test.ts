/** The whole chat with a scripted model: what the model reads after a refused call, and before the next question. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  JsonObject,
  Message,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";

let home = "";
let shop = "";
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-refusal-chat-")));
  shop = path.join(home, "shop");
  mkdirSync(path.join(shop, "secrets"), { recursive: true });
  for (const [name, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_SHELL_CONFINEMENT: "off",
  }))
    vi.stubEnv(name, value);
  execFileSync("git", ["init", "-q", shop]);
  for (const file of ["shop/.env", "shop/secrets/a.txt", "shop/a.txt", "outside.txt"])
    writeFileSync(path.join(home, file), "made-up\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const textOf = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** Makes the call that stands in the question behind CALL, then says that it is done. Keeps what it was sent. */
class CallingModel implements ModelProvider {
  readonly id = "fixture-calls";
  readonly supports = ["text", "image"] as const;
  readonly toolResultMedia = ["image"] as const;
  readonly requests: string[][] = [];

  private answer({ messages }: ModelRequest): ModelResponse {
    const asked = messages
      .map((message) => message.role === "user" && /^CALL \{.*\}$/mu.test(textOf(message)))
      .lastIndexOf(true);
    const last = textOf(messages.at(-1)!);
    if (asked === -1 || /VERIFIER|VERDICT/u.test(last)) return { content: "VERDICT: CORRECT" };
    this.requests.push(
      messages.slice(asked).map((message) => `${message.role}: ${textOf(message)}`),
    );
    if (messages.slice(asked).some((message) => message.role === "tool"))
      return { content: "It did not run." };
    const { name, args } = JSON.parse(/^CALL (\{.*\})$/mu.exec(textOf(messages[asked]!))![1]!) as {
      readonly name: string;
      readonly args: JsonObject;
    };
    return {
      content: "",
      toolCalls: [{ id: `call-${this.requests.length}`, name, arguments: args }],
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

const CALLS: readonly (readonly [string, JsonObject, string])[] = [
  ["file_read", { path: ".env" }, "this names .env, a protected path"],
  [
    "file_read",
    { path: "../outside.txt" },
    '\\"../outside.txt\\" lies outside the folder that is open here',
  ],
  ["file_read", { path: "secrets/a.txt" }, "this names secrets, a protected path"],
  ["file_read", { path: ".git/HEAD" }, "this names .git, a protected path"],
  ["file_list", { path: ".git" }, "this names .git, a protected path"],
  ["grep", { pattern: "x", path: "../" }, "lies outside the folder that is open here"],
  ["view_image", { path: ".env" }, "this names .env, a protected path"],
];

it("a refused call: the real reason, no hint and no lesson, in the chat itself", {
  timeout: 120_000,
}, async () => {
  const provider = new CallingModel();
  async function* lines(): AsyncGenerator<string> {
    for (const [name, args] of CALLS) yield `CALL ${JSON.stringify({ name, args })}`;
    yield "/exit";
  }
  const said: string[] = [];
  await chatCommand(["--model", "fixture-calls", "--session", "refusals"], {
    stdout: {
      write: (text: string) => {
        said.push(text);
        return true;
      },
    },
    isTty: false,
    provider,
    workspace: shop,
    stdin: lines(),
  });

  const after = provider.requests.filter((messages) =>
    messages.some((message) => message.startsWith("tool: ")),
  );
  expect(after.length, said.join("").slice(-3_000)).toBe(CALLS.length);
  for (const [index, [name, args, why]] of CALLS.entries()) {
    const told = after[index]!.join("\n");
    const call = `${name} ${JSON.stringify(args)}`;
    const result = after[index]!.find((message) => message.startsWith("tool: "))!;
    expect(result, call).toContain(`Not run: `);
    expect(result, call).toContain(why);
    expect(result, call).not.toMatch(/anti-leak|escapes root/u);
    expect(told, call).not.toMatch(
      /\[(?:CURIOSITY|TOOL-SKILL|PRESSURE|CREATIVITY)\]|try an alternative/u,
    );
  }
});
