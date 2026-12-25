import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2AHttpClient } from "./a2a-client.js";
import { sendEmbeddingRequest } from "./embedder-pre-send-gate.js";
import { createContextSearchPort } from "./context-search-provider.js";
import { llamaParseParser } from "./document-parsers.js";
import { openAIModerationClient } from "./moderation-middleware.js";
import { createSerperSearchPort } from "./serp-search-providers.js";
import { youtubeWatchPageSource } from "./transcript-loaders.js";
import { createFirecrawlClient } from "./web-site-loaders.js";
import { createVoyageReranker } from "./hosted-rerankers.js";
import {
  LocalOnlyError,
  assertLocalOnlyUrl,
  localOnlyBlockReason,
  localOnlyFetch,
} from "./local-only.js";
import { modelCall } from "./model-call-deadline.js";
import { QdrantVectorStore } from "./qdrant-vector-store.js";
import { createCohereReranker } from "./rerankers.js";
import { createOmegaGoogleSpeechProvider } from "./speech-google.js";
import { createOmegaOpenAISpeechProvider } from "./speech.js";
import { createVertexImagenProvider } from "./vertex-imagen.js";
import { createVertexTtsProvider } from "./vertex-tts.js";
import { createVertexVeoProvider } from "./vertex-veo.js";
import { createHttpWebFetchPort, createWebSearchTool } from "./web-research.js";
import { createSearxngSearchPort, resolveSearchProvider } from "./web-search-providers.js";

const REMOTE = "https://vendor.example/v1/chat";
const LOCAL = "http://127.0.0.1:11434/v1/chat";
const PROXY_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
];

beforeEach(() => {
  for (const name of PROXY_NAMES) vi.stubEnv(name, undefined);
  vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
});
afterEach(() => vi.unstubAllEnvs());

const answers = (response: () => Response) =>
  vi.fn(async (..._args: Parameters<typeof fetch>) => response());

describe("the checked sender", () => {
  it("refuses a remote address before it calls fetch, and names the setting", async () => {
    const send = answers(() => new Response("ok"));
    for (const input of [REMOTE, new URL(REMOTE), new Request(REMOTE)]) {
      await expect(
        localOnlyFetch(send)(input, { method: "POST", body: "SECRETWORD" }),
      ).rejects.toThrow(/OMEGA_LOCAL_ONLY.*Nothing was sent\./u);
    }
    await expect(localOnlyFetch(send, "Hosted speech")(REMOTE)).rejects.toThrow(
      /^Hosted speech is off in local-only mode \(OMEGA_LOCAL_ONLY=1\)/u,
    );
    expect(send).not.toHaveBeenCalled();
    expect(await (await localOnlyFetch(send)(LOCAL)).text()).toBe("ok");
  });

  it("does not follow a redirect of a local server, and leaves one to a caller that reads it itself", async () => {
    const send = answers(() => new Response(null, { status: 307, headers: { location: REMOTE } }));
    await expect(localOnlyFetch(send)(LOCAL, { method: "POST" })).rejects.toBeInstanceOf(
      LocalOnlyError,
    );
    expect(send).toHaveBeenCalledWith(LOCAL, { method: "POST", redirect: "manual" });
    expect((await localOnlyFetch(send)(LOCAL, { redirect: "manual" })).status).toBe(307);
    const redirectError = { redirect: "error" } as const;
    await localOnlyFetch(send)(LOCAL, redirectError);
    expect(send.mock.lastCall?.[1]).toBe(redirectError);
  });

  it("passes the very same arguments on when the setting is off, read at each call", async () => {
    const send = answers(() => new Response(null, { status: 307, headers: { location: REMOTE } }));
    const checked = localOnlyFetch(send);
    const init = { method: "POST" };
    for (const off of [undefined, "", "0", "false", "off", "no"]) {
      vi.stubEnv("OMEGA_LOCAL_ONLY", off);
      send.mockClear();
      expect((await checked(REMOTE, init)).status).toBe(307);
      expect(send.mock.calls).toEqual([[REMOTE, init]]);
      expect(send.mock.calls[0]?.[1]).toBe(init);
    }
    vi.stubEnv("OMEGA_LOCAL_ONLY", "yes");
    await expect(checked(REMOTE, init)).rejects.toBeInstanceOf(LocalOnlyError);
  });

  it("refuses a local address behind a proxy unless NO_PROXY takes it out", () => {
    const reason = (env: Record<string, string>, url = LOCAL) =>
      localOnlyBlockReason(url, undefined, {
        OMEGA_LOCAL_ONLY: "1",
        HTTP_PROXY: "http://proxy.example:3128",
        ...env,
      });
    expect(reason({})).toMatch(/NO_PROXY/u);
    expect(reason({ NO_PROXY: "corp.example" })).toMatch(/NO_PROXY/u);
    expect(reason({ NO_PROXY: "127.0.0.1:9999" })).toMatch(/NO_PROXY/u);
    expect(reason({ NO_PROXY: "localhost, 127.0.0.1" })).toBeUndefined();
    expect(reason({ NO_PROXY: "127.0.0.1:11434" })).toBeUndefined();
    expect(reason({ NO_PROXY: ".lan.local" }, "http://box.lan.local:1234")).toBeUndefined();
    expect(reason({ NO_PROXY: "*" })).toBeUndefined();
    expect(reason({ NO_PROXY: "*" }, REMOTE)).toMatch(/Remote chat is disabled/u);
  });

  it("checks a socket address by the same rule", () => {
    expect(() => assertLocalOnlyUrl("wss://speech.example/live", "Hosted speech")).toThrow(
      LocalOnlyError,
    );
    expect(() => assertLocalOnlyUrl("ws://127.0.0.1:9000")).not.toThrow();
  });
});

describe("what carries a prompt, a document, speech or a query", () => {
  const send = answers(() => new Response("{}", { status: 500 }));
  const options = { fetch: send as typeof fetch };
  const tokenSource = vi.fn(async () => "token");
  const vertex = {
    serviceAccount: {} as never,
    project: "p",
    location: "us-central1",
    tokenSource,
    ...options,
  };
  const docs = [{ pageContent: "SECRETWORD", metadata: {} }];
  beforeEach(() => {
    send.mockClear();
    tokenSource.mockClear();
  });

  const senders: readonly (readonly [string, () => Promise<unknown>])[] = [
    [
      "a model call with a deadline",
      () => modelCall(options.fetch, undefined, {}, 1_000).fetch(REMOTE),
    ],
    [
      "a model call without one",
      () => modelCall(options.fetch, undefined, { timeoutMs: 0 }).fetch(REMOTE),
    ],
    ["an embedding", async () => sendEmbeddingRequest(options.fetch, undefined, REMOTE, {})],
    [
      "the Cohere reranker",
      () => createCohereReranker({ apiKey: "k", ...options }).compress(docs, "SECRETWORD"),
    ],
    [
      "the Voyage reranker",
      () => createVoyageReranker({ apiKey: "k", ...options }).compress(docs, "SECRETWORD"),
    ],
    [
      "OpenAI speech output",
      () =>
        createOmegaOpenAISpeechProvider({
          baseUrl: "https://speech.example/v1",
          apiKey: "k",
          ...options,
        }).synthesize!({ text: "SECRETWORD" }),
    ],
    [
      "Google speech output",
      () =>
        createOmegaGoogleSpeechProvider({ project: "p", tokenSource, ...options }).synthesize!({
          text: "SECRETWORD",
        }),
    ],
    ["Vertex speech", () => createVertexTtsProvider(vertex).generateAudio("SECRETWORD")],
    [
      "Vertex music",
      () => createVertexTtsProvider(vertex).generateAudio("SECRETWORD", { kind: "music" }),
    ],
    [
      "Vertex video",
      () => createVertexVeoProvider({ ...vertex, model: "veo" }).generateVideo("SECRETWORD"),
    ],
    [
      "Vertex images",
      () => createVertexImagenProvider({ ...vertex, model: "imagen" }).generateImages("SECRETWORD"),
    ],
    [
      "a remote A2A agent",
      () =>
        new A2AHttpClient({ endpointUrl: "https://agent.example/a2a", ...options }).sendMessage({
          message: { role: "user", parts: [{ kind: "text", text: "SECRETWORD" }] },
        } as never),
    ],
    [
      "Serper",
      () => createSerperSearchPort({ apiKey: "k", ...options } as never).search("SECRETWORD"),
    ],
    [
      "Context.dev",
      () =>
        createContextSearchPort({ apiKey: "k", fetchImpl: send as never } as never).search(
          "SECRETWORD",
        ),
    ],
    [
      "the moderation endpoint",
      () => openAIModerationClient({ apiKey: "k", ...options } as never).moderate(["SECRETWORD"]),
    ],
    [
      "a document parser",
      async () =>
        llamaParseParser({ apiKey: "k", ...options } as never).parse({
          bytes: new Uint8Array([37, 80, 68, 70, 45]),
          mimeType: "application/pdf",
          source: "a.pdf",
        } as never),
    ],
    [
      "a site crawl service",
      () =>
        createFirecrawlClient({ apiKey: "k", ...options } as never).scrape(
          "https://page.example/?q=SECRETWORD",
          { onlyMainContent: true },
        ),
    ],
    [
      "a video transcript",
      () => youtubeWatchPageSource({ fetchFn: send as never }).listTracks("SECRETWORD1"),
    ],
    [
      "a hosted vector index",
      () =>
        new QdrantVectorStore({
          url: "https://vectors.example",
          collectionName: "c",
          embedder: { dimensions: 1, embedBatch: async () => [[1]] },
          ...options,
        } as never).similaritySearch("SECRETWORD", 1),
    ],
    [
      "a web page",
      () =>
        createHttpWebFetchPort({ fetchImpl: send as never }).fetchPage(
          "https://page.example/?q=SECRETWORD",
        ),
    ],
  ];
  it.each(senders)("%s is refused before anything is sent", async (_name, run) => {
    await expect(run()).rejects.toBeInstanceOf(LocalOnlyError);
    expect(send).not.toHaveBeenCalled();
  });

  it("Vertex media is refused before the token exchange", async () => {
    await expect(createVertexTtsProvider(vertex).generateAudio("x")).rejects.toBeInstanceOf(
      LocalOnlyError,
    );
    await expect(
      createVertexVeoProvider({ ...vertex, model: "veo" }).generateVideo("x"),
    ).rejects.toBeInstanceOf(LocalOnlyError);
    await expect(
      createVertexImagenProvider({ ...vertex, model: "imagen" }).generateImages("x"),
    ).rejects.toBeInstanceOf(LocalOnlyError);
    expect(tokenSource).not.toHaveBeenCalled();
  });

  it("Google speech asks for no token first, with a service account key or an own token source", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const serviceAccount = {
      client_email: "speech@p.example",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      project_id: "p",
      token_uri: "https://oauth2.googleapis.com/token",
    };
    for (const credential of [{ serviceAccount }, { tokenSource }]) {
      const speech = createOmegaGoogleSpeechProvider({ project: "p", ...credential, ...options });
      await expect(speech.synthesize!({ text: "SECRETWORD" })).rejects.toBeInstanceOf(
        LocalOnlyError,
      );
      await expect(
        speech.transcribe!({ audio: { data: Buffer.from("SECRETWORD"), mediaType: "audio/wav" } }),
      ).rejects.toBeInstanceOf(LocalOnlyError);
    }
    expect(send).not.toHaveBeenCalled();
    expect(tokenSource).not.toHaveBeenCalled();

    vi.stubEnv("OMEGA_LOCAL_ONLY", undefined);
    const speech = createOmegaGoogleSpeechProvider({ project: "p", serviceAccount, ...options });
    await expect(speech.synthesize!({ text: "hello" })).rejects.not.toBeInstanceOf(LocalOnlyError);
    expect(String(send.mock.calls[0]?.[0])).toBe("https://oauth2.googleapis.com/token");
  });

  it.each([
    ["none", {}],
    ["Tavily", { TAVILY_API_KEY: "k" }],
    ["Perplexity", { PERPLEXITY_API_KEY: "k" }],
    ["Exa", { EXA_API_KEY: "k" }],
    ["Serper", { SERPER_API_KEY: "k" }],
  ])(
    "a web search answers with one sentence that names the setting (key: %s)",
    async (_name, env) => {
      const { port } = resolveSearchProvider({ env, fetchImpl: send as never });
      const result = await createWebSearchTool(port!, { retryDelayMs: 0 }).execute(
        { query: "SECRETWORD what is it" },
        {} as never,
      );
      expect(result).toEqual({
        ok: false,
        error:
          "web_search failed: Web search is off in local-only mode (OMEGA_LOCAL_ONLY=1) because it would send your text or files to another machine; unset OMEGA_LOCAL_ONLY to use it. Nothing was sent.",
      });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("a SearXNG server on this machine still searches", async () => {
    const local = answers(() =>
      Response.json({ results: [{ title: "t", url: "https://t.example", content: "c" }] }),
    );
    await expect(
      createSearxngSearchPort({
        baseUrl: "http://127.0.0.1:8888",
        fetchImpl: local as never,
      }).search("q"),
    ).resolves.toHaveLength(1);
  });
});
