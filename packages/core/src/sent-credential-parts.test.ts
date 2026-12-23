import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider } from "./models.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { sentCredentialParts } from "./sent-credential-parts.js";
import type { ModelRequest } from "./types.js";

// Made-up values only.
const SECRET = ["harbour", "Gate", "77xq"].join("/");
const PAIR = `mia-lab-4:${SECRET}`;
const basic = (login: string) => `Basic ${Buffer.from(login).toString("base64")}`;

afterEach(() => resetKnownSecretValuesSourcesForTests());

describe("the parts of a sent credential", () => {
  it.each([
    ["x-api-key", PAIR, [SECRET, "mia-lab-4"]],
    ["authorization", `ApiKey ${PAIR}`, [PAIR, SECRET, "mia-lab-4"]],
    ["authorization", basic(PAIR), [basic(PAIR).slice(6), PAIR, SECRET, "mia-lab-4"]],
    ["cookie", `sid=${SECRET}; lang=en`, [SECRET]],
    ["x-api-key", `org:mia:${SECRET}`, [`mia:${SECRET}`, SECRET]],
    ["x-api-key", "mia:93847562", ["93847562"]],
    ["x-api-key", "mia:green-boat-behind-the-pier", ["green-boat-behind-the-pier"]],
    [
      "authorization",
      `Digest username="mia", response="${SECRET}"`,
      [SECRET, `username="mia", response="${SECRET}"`],
    ],
  ])("%s: %s", (header, value, parts) => {
    expect([...sentCredentialParts(header, value)].sort()).toEqual(
      [...parts].filter((part) => part.length >= 8).sort(),
    );
  });

  it("takes only the second side in a header that names no credential, and only of a single pair", () => {
    expect(sentCredentialParts("x-org", `mia-lab-4:${SECRET}`)).toEqual([SECRET]);
    for (const value of [
      SECRET,
      "https://models.example/v1:8443",
      `seen at 10:31 by ${SECRET}`,
      "context-1m-2025-08-07,tools-2025-04-04",
    ])
      expect(sentCredentialParts("x-org", value), value).toEqual([]);
  });

  it.each([
    ["x-api-key", "team:production"],
    ["x-api-key", "production:team"],
    ["authorization", "ApiKey my-local-team:not configured"],
    ["authorization", basic("username:password")],
    ["authorization", basic("Postgres:Placeholder")],
    ["x-org", "localhost:18977"],
    ["x-org", "acme:127.0.0.1"],
    ["x-api-key", "acme:k3y"],
    ["x-api-key", "just-one-key-0001"],
    ["x-api-key", ""],
  ])("counts no ordinary word, address or short part: %s: %s", (header, value) => {
    const parts = sentCredentialParts(header, value);
    for (const word of [
      "production",
      "my-local-team",
      "configured",
      "not configured",
      "username",
      "password",
      "Postgres",
      "Placeholder",
      "localhost",
      "127.0.0.1",
      "k3y",
    ])
      expect(parts).not.toContain(word);
  });
});

describe("a refusal that repeats a part of what was sent", () => {
  const request: ModelRequest = {
    agent: { name: "parts", instructions: "", model: "small" },
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    modalities: ["text"],
  };
  const lower = (text: string) => text.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase());
  const said = async (
    echoed: string,
    sent: { readonly key?: string; readonly headers?: Record<string, string> },
    anthropic = false,
  ) => {
    const answer = async () =>
      new Response(
        JSON.stringify({ error: { message: `caller <${echoed}> is not known in production` } }),
        { status: 401 },
      );
    const shared = {
      id: "parts",
      model: "small",
      baseUrl: "https://models.example/v1",
      defaultHeaders: sent.headers ?? {},
      fetch: answer as typeof fetch,
    };
    const key = sent.key ?? "made-up-key-0001";
    const provider = anthropic
      ? new AnthropicMessagesProvider({ ...shared, authMode: "apiKey", token: () => key })
      : new ChatCompletionsCompatibleProvider({ ...shared, apiKey: key });
    return await provider.generate(request).then(
      () => "answered",
      (error: Error) => error.message,
    );
  };

  it.each([false, true])(
    "hides the part and leaves the other words (Anthropic messages: %s)",
    async (anthropic) => {
      for (const sent of [
        { key: PAIR },
        { headers: { "x-lab-token": PAIR } },
        { headers: { "x-lab-login": basic(PAIR), "x-lab-auth": basic(PAIR) } },
        { headers: { "x-org": PAIR } },
        { headers: { "x-lab-cookie": `sid=${SECRET}; lang=en` } },
      ]) {
        for (const echoed of [
          SECRET,
          encodeURIComponent(SECRET),
          lower(encodeURIComponent(SECRET)),
          PAIR,
          sent.key ?? Object.values(sent.headers!)[0]!,
        ]) {
          const text = await said(echoed, sent, anthropic);
          expect(text).toContain("caller <");
          expect(text).toContain("> is not known in production");
          expect(text, JSON.stringify(sent)).not.toMatch(/harbour|77xq/);
        }
      }
    },
  );

  it("leaves the version and the features that an Anthropic request names", async () => {
    const text = "2023-06-01 or fine-grained-tool-streaming-2025-05-14";
    expect(
      await said(
        text,
        { headers: { "anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } },
        true,
      ),
    ).toContain(text);
  });

  it("leaves an ordinary word that is one side of a pair", async () => {
    expect(await said("team", { headers: { "x-api-key": "team:production" } })).toContain(
      "caller <team> is not known in production",
    );
    expect(
      await said("mia", { headers: { "proxy-authorization": basic("mia:production") } }),
    ).toContain("caller <mia> is not known in production");
  });
});
