import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider } from "./models.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { sentCredentialParts, sentCredentialValues } from "./sent-credential-parts.js";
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

const GENERATED = ["a8F3kd92", "LmQ0xZ71"].join("");
const HEX = ["0f3c9b71d2e84a56", "9c0d7e1fa2b35846"].join("");

describe("keys with a dot or a bar, and a login without the word Basic", () => {
  it.each([
    ["x-api-key", `${HEX}.${GENERATED}`],
    ["x-api-key", `mia-lab|${GENERATED}`],
    ["x-org", `mia-lab|${GENERATED}`],
    ["x-auth", Buffer.from(`mia:${GENERATED}`).toString("base64")],
    ["x-auth", Buffer.from(`mia:${GENERATED}`).toString("base64url")],
    ["x-org", Buffer.from(`mia:${GENERATED}`).toString("base64")],
    ["authorization", `Token ${Buffer.from(`mia:${GENERATED}`).toString("base64")}`],
  ])("%s: %s", (header, value) => {
    expect(sentCredentialParts(header, value)).toContain(GENERATED);
  });

  it.each([
    "service-account.production.json",
    "notes.2025-04-14T10.md",
    "omega-1.10.0-beta.20251224",
    "gpt-4.1-mini-2025-04-14",
    "auth.eu-west-1.models.example",
    "ip-10-0-31-7.ec2.internal",
    "d111111abcdef8.cloudfront.net",
    "e3b0c44298fc1c149afbf4c8996fb924",
    "production",
  ])("a file name, version, host name or plain value has no part: %s", (value) => {
    for (const header of ["x-api-key", "authorization", "x-org"])
      expect(sentCredentialParts(header, value), header).toEqual([]);
  });
});

describe("a header that names a route", () => {
  it.each([
    ["x-model", "openai:gpt-4.1-mini"],
    ["x-model-route", "openrouter:meta-llama/Llama-3.1-70B-Instruct"],
    ["x-model", "openai|gpt-4.1-mini-2025-04-14"],
    ["x-region", "aws:us-east-1"],
  ])("is hidden as a whole only: %s: %s", (header, value) => {
    expect(sentCredentialValues(header, value)).toEqual([value]);
  });

  it.each([
    ["x-upstream-login", "mia:Sunflower-77"],
    ["x-provider-user", "openai:harbour-gate-77"],
    ["x-model-pwd", "openai:93847562"],
    ["x-region-session", "aws:ab12c-de34f-gh56i"],
    ["x-provider", "openai:harbour-gate-7"],
    ["x-login", "azure:Harbour-2024"],
    ["x-pin", "google:93847562"],
    ["x-upstream", "mia:harbour-gate-77"],
    ["x-model", "mia:harbour-gate-77"],
    ["x-lab", `openai:${GENERATED}`],
    ["x-model", `openai:${GENERATED}`],
    ["x-org", PAIR],
    ["x-api-key", `openai:${GENERATED}`],
  ])("a secret beside a vendor is no route: %s: %s", (header, value) => {
    expect(sentCredentialValues(header, value)).toEqual(
      expect.arrayContaining([value, value.slice(value.indexOf(":") + 1)]),
    );
  });
});

it("hides the password behind an id with a bar, also when the password has one", () => {
  const login = "auth0|mia:Sunflower-|77-lane";
  for (const [header, value] of [
    ["x-org", login],
    ["x-api-key", login],
    ["authorization", `Basic ${Buffer.from(login).toString("base64")}`],
  ] as const)
    expect(sentCredentialParts(header, value), header).toContain("Sunflower-|77-lane");
});

it("reads a long value that is no name at its end without delay", () => {
  const value = `openai:${"ab-12-".repeat(2_000)}x!`;
  expect(sentCredentialValues("x-model", value)).toContain(value);
  expect(sentCredentialParts("x-api-key", `mia.${"ab1-".repeat(2_000)}!`)).toHaveLength(1);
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

  it.each([false, true])(
    "leaves ordinary error texts as they are (Anthropic messages: %s)",
    async (anthropic) => {
      const headers = {
        "x-model": "openai:gpt-4.1-mini",
        "x-region": "aws:us-east-1",
        "x-lab-token": `${HEX}.${GENERATED}`,
        "x-lab-auth": Buffer.from("mia:production").toString("base64"),
        "x-lab-key": "team|production",
      };
      for (const text of [
        "The model gpt-4.1-mini does not exist or you do not have access to it.",
        "Model gpt-4.1-mini is not available in us-east-1, try eu-west-1.",
        "Cannot read service-account.json: no such file, open config.production.yaml.",
        "Unsupported API version 2025-04-14.preview, use v1.10.0 or later.",
        "getaddrinfo ENOTFOUND api.models.example (127.0.0.1:18977)",
        "Rate limit of team mia in production reached, retry in 7.66s (request req_0a1b2c3d4e5f).",
        "Invalid 'max_tokens': integer above maximum value 128000 | code=integer_above_max_value",
      ])
        expect(await said(text, { headers }, anthropic)).toContain(
          `<${text}>`.replaceAll('"', '\\"'),
        );
      expect(await said(GENERATED, { headers }, anthropic)).toContain("caller <[redacted]>");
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
