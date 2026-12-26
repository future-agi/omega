/** The whole chat with a scripted model: a web address that `web_fetch` refuses by itself gets no card, any other address does. Nothing is sent anywhere: the one card is answered with no. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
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
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-web-address-")));
  shop = path.join(home, "shop");
  mkdirSync(shop);
  for (const [name, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_SHELL_CONFINEMENT: "off",
    OMEGA_WEB_FETCH_ALLOW_CIDRS: "",
  }))
    vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const textOf = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** Opens the address that stands behind OPEN in the question, then says that it is done. Keeps what the tool answered. */
class ReadingModel implements ModelProvider {
  readonly id = "fixture-reads";
  readonly supports = ["text"] as const;
  readonly told: string[] = [];

  private answer({ messages }: ModelRequest): ModelResponse {
    const asked = messages
      .map((message) => message.role === "user" && /^OPEN \S+$/mu.test(textOf(message)))
      .lastIndexOf(true);
    if (asked === -1 || /VERIFIER|VERDICT/u.test(textOf(messages.at(-1)!)))
      return { content: "VERDICT: CORRECT" };
    const result = messages.slice(asked).find((message) => message.role === "tool");
    if (result !== undefined) {
      this.told.push(textOf(result));
      return { content: "I could not read it." };
    }
    const url = /^OPEN (\S+)$/mu.exec(textOf(messages[asked]!))![1]!;
    return {
      content: "",
      toolCalls: [{ id: `call-${asked}`, name: "web_fetch", arguments: { url } }],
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

it("this computer and one's own network: no card, and the tool's own refusal", {
  timeout: 120_000,
}, async () => {
  const provider = new ReadingModel();
  const cards: string[] = [];
  async function* lines(): AsyncGenerator<string> {
    yield "OPEN http://localhost:3000/";
    yield "OPEN http://10.0.0.5/";
    yield "OPEN https://example.invalid/";
    yield "/exit";
  }
  await chatCommand(["--model", "fixture-reads", "--session", "addresses"], {
    stdout: { write: () => true },
    isTty: true,
    provider,
    workspace: shop,
    stdin: lines(),
    confirm: (request) => {
      cards.push(JSON.stringify(request));
      return Promise.resolve(false);
    },
  });

  expect(cards).toHaveLength(1);
  expect(cards[0]).toContain("example.invalid");
  const [here, own, other] = provider.told;
  expect(here).toContain("web_fetch failed: Refusing a localhost or metadata web destination.");
  expect(own).toContain("web_fetch failed: Refusing a non-public web destination.");
  expect(own).toContain("chat.webFetch.allowCidrs");
  expect(other).not.toContain("web_fetch failed");
});
