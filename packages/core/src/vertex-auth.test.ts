import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createServiceAccountTokenSource, createVertexGeminiProvider, type VertexGeminiProviderOptions } from "./vertex-auth.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const sa = { client_email: "svc@proj.iam.gserviceaccount.com", private_key: privateKey, token_uri: "https://oauth2.test/token" };

function decodeClaims(assertion: string): Record<string, unknown> {
  const part = (assertion.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(part, "base64").toString());
}

describe("vertex-auth — service-account token minting", () => {
  it("signs a JWT-bearer assertion with the right claims and returns the access token", async () => {
    let captured: { url: string; body: string } | undefined;
    const fetchMock = (async (url: string, init: { body: string }) => {
      captured = { url, body: init.body };
      return { ok: true, json: async () => ({ access_token: "tok-1", expires_in: 3600 }) };
    }) as unknown as typeof fetch;
    const getToken = createServiceAccountTokenSource(sa, { fetch: fetchMock, now: () => 1_000_000_000_000 });
    expect(await getToken()).toBe("tok-1");
    expect(captured?.url).toBe("https://oauth2.test/token");
    const assertion = decodeURIComponent((captured?.body ?? "").split("assertion=")[1] ?? "");
    const claims = decodeClaims(assertion);
    expect(claims.iss).toBe(sa.client_email);
    expect(claims.aud).toBe(sa.token_uri);
    expect(String(claims.scope)).toContain("cloud-platform");
    expect((claims.exp as number) - (claims.iat as number)).toBe(3600);
  });

  it("caches the token within TTL and refreshes after expiry", async () => {
    let calls = 0;
    let t = 1_000_000_000_000;
    const fetchMock = (async () => {
      calls += 1;
      return { ok: true, json: async () => ({ access_token: `tok-${calls}`, expires_in: 3600 }) };
    }) as unknown as typeof fetch;
    const getToken = createServiceAccountTokenSource(sa, { fetch: fetchMock, now: () => t });
    expect(await getToken()).toBe("tok-1");
    expect(await getToken()).toBe("tok-1"); // cached, no second exchange
    expect(calls).toBe(1);
    t += 3_600_000; // past expiry (minus skew)
    expect(await getToken()).toBe("tok-2");
    expect(calls).toBe(2);
  });

  it("throws on a token-exchange failure", async () => {
    const fetchMock = (async () => ({ ok: false, status: 401, text: async () => "unauthorized" })) as unknown as typeof fetch;
    const getToken = createServiceAccountTokenSource(sa, { fetch: fetchMock, now: () => 1 });
    await expect(getToken()).rejects.toThrow(/token exchange failed: 401/);
  });

  it("builds a Vertex Gemini provider pointed at the openapi endpoint", () => {
    const provider = createVertexGeminiProvider({
      serviceAccount: sa,
      project: "my-proj",
      location: "us-central1",
      model: "gemini-2.0-flash",
      tokenSource: async () => "tok",
    });
    expect(provider.id).toBe("vertex:gemini-2.0-flash@us-central1");
    expect(provider.supports).toContain("text");
  });
});

// F-115: `tokenSource` alone is a supported way to authenticate (the runtime never touches the service
// account when it is set), so the options type must accept it without a `serviceAccount`.
describe("createVertexGeminiProvider credential options", () => {
  const srcDir = dirname(fileURLToPath(import.meta.url));

  /** Type-check an in-memory fixture next to vertex-auth.ts with the package's own compiler options. */
  function typeCheckFixture(source: string): string[] {
    const configPath = join(srcDir, "..", "tsconfig.json");
    const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, dirname(configPath));
    const options = { ...parsed.options, noEmit: true, declaration: false, declarationMap: false, sourceMap: false };
    const fixturePath = join(srcDir, "vertex-auth.type-fixture.ts");
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    const readFile = host.readFile.bind(host);
    host.getSourceFile = (fileName, languageVersion, ...rest) =>
      fileName === fixturePath ? ts.createSourceFile(fileName, source, languageVersion, true) : getSourceFile(fileName, languageVersion, ...rest);
    host.fileExists = (fileName) => fileName === fixturePath || fileExists(fileName);
    host.readFile = (fileName) => (fileName === fixturePath ? source : readFile(fileName));
    const program = ts.createProgram([fixturePath], options, host);
    return ts.getPreEmitDiagnostics(program, program.getSourceFile(fixturePath))
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  }

  it("accepts a tool-result image: Gemini on Vertex takes the screenshot through the user-message bridge", () => {
    const provider = createVertexGeminiProvider({ model: "gemini-3.5-flash", project: "p", location: "global", tokenSource: () => "t" });
    expect(provider.toolResultMedia).toEqual(["image"]);
  });

  it("type-checks a tokenSource-only configuration, and still rejects one with neither credential", () => {
    const diagnostics = typeCheckFixture(`
      import { createVertexGeminiProvider } from "./vertex-auth.js";
      createVertexGeminiProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok" });
      createVertexGeminiProvider({
        project: "p",
        location: "global",
        model: "gemini-3.5-flash",
        serviceAccount: { client_email: "svc@p.iam.gserviceaccount.com", private_key: "k" }
      });
      // @ts-expect-error a provider needs a serviceAccount or a tokenSource
      createVertexGeminiProvider({ project: "p", location: "global", model: "gemini-3.5-flash" });
    `);
    expect(diagnostics).toEqual([]);
  }, 20_000);

  it("authenticates with tokenSource alone", async () => {
    let authorization: string | undefined;
    const options: VertexGeminiProviderOptions = {
      project: "my-proj",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok-from-source",
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
        return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      }) as typeof fetch
    };
    const provider = createVertexGeminiProvider(options);
    const response = await provider.generate({
      agent: { id: "a", name: "A", instructions: "x", model: provider.id },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    expect(response.content).toBe("ok");
    expect(authorization).toBe("Bearer tok-from-source");
  });

  it("bridges tool-result images as a user message by default and when toolResultImageBridge is set", async () => {
    const plain = createVertexGeminiProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok" });
    expect(plain.toolResultMedia).toEqual(["image"]);
    let body: { readonly messages: ReadonlyArray<Record<string, unknown>> } | undefined;
    const bridged = createVertexGeminiProvider({
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok",
      toolResultImageBridge: "user-message",
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "I see it" }, finish_reason: "stop" }] });
      }) as typeof fetch
    });
    expect(bridged.toolResultMedia).toEqual(["image"]);
    await bridged.generate({
      agent: { id: "a", name: "A", instructions: "x", model: bridged.id },
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "s1", name: "computer_screenshot", arguments: {} }] },
        { role: "tool", name: "computer_screenshot", toolCallId: "s1", content: [{ type: "text", text: "{}" }, { type: "image", data: "PIXELS", mimeType: "image/png" }] }
      ],
      tools: [],
      modalities: ["text", "image"]
    });
    expect(body?.messages.map((message) => message.role)).toEqual(["assistant", "tool", "user"]);
    expect(JSON.stringify(body?.messages[2])).toContain("data:image/png;base64,PIXELS");
  });

  it("fails with a clear error when neither serviceAccount nor tokenSource is supplied", () => {
    const neither = { project: "p", location: "global", model: "gemini-3.5-flash" } as unknown as VertexGeminiProviderOptions;
    expect(() => createVertexGeminiProvider(neither)).toThrow(/needs a serviceAccount or a tokenSource/);
  });
});

describe("the token exchange and a redirect", () => {
  /** Google's token address answers with a redirect to `location`; every other address gives a token. */
  const exchange = async (location: string) => {
    const asked: string[] = [];
    const fetchMock = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return asked.length === 1
        ? new Response(null, { status: 307, headers: { location } })
        : Response.json({ access_token: "test-token", expires_in: 3600 });
    }) as typeof fetch;
    const token = await createServiceAccountTokenSource(sa, { fetch: fetchMock })().catch(
      (error: unknown) => String(error),
    );
    return { asked, token };
  };

  it("stops at another host, and names it", async () => {
    const { asked, token } = await exchange("https://elsewhere.test/token?x=1");
    expect(asked).toEqual([sa.token_uri]);
    expect(token).toContain("https://oauth2.test redirected the request to https://elsewhere.test,");
    expect(token).toContain("If the service has moved there, set that address instead.");
    expect(token).not.toContain("x=1");
  });

  it("goes on at its own host", async () => {
    const { asked, token } = await exchange("/v2/token");
    expect(asked).toEqual([sa.token_uri, "https://oauth2.test/v2/token"]);
    expect(token).toBe("test-token");
  });
});
