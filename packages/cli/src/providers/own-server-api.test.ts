import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModelRegistry, type ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OmegaProviderStore } from "./provider-store.js";
import { resolveModelSelection } from "./resolve-selection.js";

/** `--model openai/<name>`: a server of the person's own may have only Chat Completions, and the vendor's gets one request. */
const OWN = "http://127.0.0.1:9/v1";
let home: string;
let sent: { url: string; body: Record<string, unknown> }[];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-own-server-api-"));
  sent = [];
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const request: ModelRequest = {
  agent: { id: "a", name: "a", instructions: "Be short.", model: "my-model" },
  messages: [
    { role: "system", content: "Be short." },
    { role: "user", content: "hi" },
  ],
  tools: [],
  modalities: ["text"],
};

/** One turn with `--model openai/my-model`; `responses` answers on /responses. */
async function turn(address: string | undefined, responses: () => Response): Promise<string> {
  const env = {
    OMEGA_HOME: home,
    OPENAI_API_KEY: "made-up",
    ...(address !== undefined ? { OPENAI_BASE_URL: address } : {}),
  } as NodeJS.ProcessEnv;
  const resolved = await resolveModelSelection({
    selection: { ref: { providerId: "openai", modelId: "my-model" } },
    registry: builtinModelRegistry(),
    store: new OmegaProviderStore({ env }),
    env,
    fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return String(url).endsWith("/responses")
        ? responses()
        : Response.json({
            choices: [
              { message: { role: "assistant", content: "from chat" }, finish_reason: "stop" },
            ],
          });
    }) as typeof fetch,
  });
  if (!resolved.ok) throw new Error(resolved.message);
  return String((await resolved.provider.generate(request)).content);
}
const absent = () => Response.json({ detail: "Not Found" }, { status: 404 });
const answered = () =>
  Response.json({
    id: "r",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "from responses" }],
      },
    ],
  });

describe("--model openai/<name> against a server of one's own", () => {
  it("answers over Chat Completions when the server has no Responses API", async () => {
    expect(await turn(OWN, absent)).toBe("from chat");
    expect(sent.map(({ url }) => url)).toEqual([`${OWN}/responses`, `${OWN}/chat/completions`]);
    expect(sent[1]?.body).toMatchObject({ model: "my-model" });
  });
  it("sends a server that has it the request that the vendor gets, and no other", async () => {
    expect(await turn(OWN, answered)).toBe("from responses");
    expect(await turn(undefined, answered)).toBe("from responses");
    expect(sent.map(({ url }) => url)).toEqual([
      `${OWN}/responses`,
      "https://api.openai.com/v1/responses",
    ]);
    expect(sent[0]?.body).toEqual(sent[1]?.body);
  });
  it.each([undefined, "https://api.openai.com/v1", "https://gateway.futureagi.com/v1"])(
    "asks the vendor or the gateway once, also after a 404 (address: %s)",
    async (address) => {
      await expect(turn(address, absent)).rejects.toThrow(/404/u);
      expect(sent).toHaveLength(1);
    },
  );
});
