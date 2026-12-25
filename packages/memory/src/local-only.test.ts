import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAzureSearchFetchClient,
  createChromaFetchClient,
  createDatabricksVectorSearchFetchClient,
  createElasticFetchClient,
  createMilvusFetchClient,
  createMochowFetchClient,
  createPineconeFetchClient,
  createQdrantFetchClient,
  createTurbopufferFetchClient,
  createUpstashVectorFetchClient,
  createWeaviateFetchClient,
  createKuzuFetchClient,
  createNeo4jQueryClient,
  createNeptuneAnalyticsFetchClient,
  createNeptuneFetchClient,
  createS3VectorsFetchClient,
} from "./backends/index.js";
import { httpCrawlFetch } from "./ingest/connector-crawl.js";
import { LocalOnlyError } from "./local-only.js";
import {
  createGeminiMultimodalAdapters,
  createGeminiMultimodalEmbedder,
  createGeminiVisualListwiseScorer,
  createHttpLateInteractionEncoder,
  createOpenRouterMultimodalAdapters,
  createOpenRouterVisualListwiseScorer,
} from "./multimodal/index.js";
import { OmegaRemoteMemoryBackend } from "./remote-memory-backend.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { createMemoryRouterProxy, REQUIRED_TENANT_HEADERS } from "./router/memory-router-proxy.js";
import { TrajectDbMemoryBackend } from "./traject-memory-bridge.js";

/** What this package sends. With `OMEGA_LOCAL_ONLY=1` none of it may leave the machine; without it, nothing changes. */
const send = vi.fn(async () => new Response("{}", { status: 200 }));
const REMOTE = "https://store.example";
const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [
  name,
  name.toLowerCase(),
]);
beforeEach(() => {
  for (const name of PROXIES) vi.stubEnv(name, undefined);
  vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
  vi.stubGlobal("fetch", send);
  send.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const png = { bytes: new Uint8Array([137, 80, 78, 71]), mediaType: "image/png" };
const wav = { bytes: new TextEncoder().encode("SECRETWORD"), mediaType: "audio/wav" };
const mp4 = { bytes: wav.bytes, mediaType: "video/mp4" };
const pdf = { bytes: wav.bytes, mediaType: "application/pdf" };
const candidates = [
  { recordId: "r", stage1Rank: 1, stage1Score: 1, citation: "c", textPreview: "SECRETWORD" },
];
const key = { apiKey: "k" };
const aws = { region: "us-east-1", credentials: { accessKeyId: "a", secretAccessKey: "s" } };
type Client = Readonly<Record<string, (...args: never[]) => Promise<unknown>>>;
/** Every one of these clients has one method that sends. */
const call = (client: object): Promise<unknown> => {
  const name = [
    "request",
    "query",
    "run",
    "execute",
    "send",
    "cypher",
    "openCypher",
    "executeQuery",
  ].find((key) => key in client);
  if (name === undefined) throw new Error(`no sending method: ${Object.keys(client).join(", ")}`);
  return (client as Client)[name]!(...(["POST", "/x", { text: "SECRETWORD" }] as never[]));
};

const gemini = createGeminiMultimodalAdapters(key);
const openRouter = createOpenRouterMultimodalAdapters(key);
const senders: readonly (readonly [string, () => Promise<unknown>])[] = [
  ["Gemini image text", () => gemini.visionExtractor!.extractImage!(png as never)],
  ["Gemini PDF text", () => gemini.visionExtractor!.extractPdfPages!(pdf as never)],
  ["Gemini audio", () => gemini.audioTranscriber!.transcribeAudio(wav as never)],
  ["Gemini video", () => gemini.videoAnalyzer!.analyzeVideo(mp4 as never)],
  ["Gemini embeddings", () => createGeminiMultimodalEmbedder(key).embed("SECRETWORD")],
  ["OpenRouter image text", () => openRouter.visionExtractor!.extractImage!(png as never)],
  ["OpenRouter PDF text", () => openRouter.visionExtractor!.extractPdfPages!(pdf as never)],
  ["OpenRouter audio", () => openRouter.audioTranscriber!.transcribeAudio(wav as never)],
  ["OpenRouter video", () => openRouter.videoAnalyzer!.analyzeVideo(mp4 as never)],
  [
    "a page encoder",
    () =>
      createHttpLateInteractionEncoder({
        baseUrl: REMOTE,
        modelId: "m",
        embeddingDim: 1,
      }).encodeQuery({ query: "SECRETWORD" }),
  ],
  [
    "the Gemini page ranking",
    () => createGeminiVisualListwiseScorer(key).scoreBatch({ query: "SECRETWORD", candidates }),
  ],
  [
    "the OpenRouter page ranking",
    () => createOpenRouterVisualListwiseScorer(key).scoreBatch({ query: "SECRETWORD", candidates }),
  ],
  [
    "a web page",
    () => httpCrawlFetch({ allowPrivateNetwork: true })("https://page.example/?q=SECRETWORD"),
  ],
  [
    "a remote memory server",
    () =>
      new OmegaRemoteMemoryBackend({ baseUrl: REMOTE }).retrieve({ text: "SECRETWORD" } as never),
  ],
  ["Azure AI Search", () => call(createAzureSearchFetchClient({ endpoint: REMOTE, apiKey: "k" }))],
  ["Chroma", () => call(createChromaFetchClient({ url: REMOTE }))],
  [
    "Databricks",
    () => call(createDatabricksVectorSearchFetchClient({ workspaceUrl: REMOTE, token: "t" })),
  ],
  ["Elasticsearch", () => call(createElasticFetchClient({ url: REMOTE }))],
  ["Kuzu", () => call(createKuzuFetchClient({ url: REMOTE }))],
  ["Milvus", () => call(createMilvusFetchClient({ url: REMOTE }))],
  [
    "Mochow",
    () => call(createMochowFetchClient({ baseUrl: REMOTE, account: "a", apiKey: "k" } as never)),
  ],
  ["Neo4j", () => call(createNeo4jQueryClient({ url: REMOTE }))],
  ["Neptune", () => call(createNeptuneFetchClient({ endpoint: REMOTE, ...aws } as never))],
  [
    "Neptune Analytics",
    () => call(createNeptuneAnalyticsFetchClient({ graphIdentifier: "g", ...aws } as never)),
  ],
  ["Pinecone", () => call(createPineconeFetchClient({ host: REMOTE, apiKey: "k" }))],
  ["Qdrant", () => call(createQdrantFetchClient({ url: REMOTE }))],
  ["S3 Vectors", () => call(createS3VectorsFetchClient({ ...aws } as never))],
  ["turbopuffer", () => call(createTurbopufferFetchClient({ baseUrl: REMOTE, apiKey: "k" }))],
  ["Upstash", () => call(createUpstashVectorFetchClient({ url: REMOTE, token: "t" } as never))],
  ["Weaviate", () => call(createWeaviateFetchClient({ url: REMOTE }))],
];

describe("local-only mode in the memory package", () => {
  it.each(senders)("%s is refused before anything is sent", async (_name, run) => {
    const error: unknown = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalOnlyError);
    // It opens with the name of the thing for a person, not with a name from the code.
    expect((error as Error).message).toMatch(/^[A-Z].*OMEGA_LOCAL_ONLY.*Nothing was sent\./u);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(senders)("%s goes out as before when the setting is off", async (_name, run) => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", undefined);
    await run().catch(() => undefined);
    expect(send).toHaveBeenCalled();
  });

  it("a remote TrajectDB is refused, which sends without fetch", async () => {
    await expect(
      new TrajectDbMemoryBackend({ baseUrl: REMOTE }).searchHybrid("SECRETWORD"),
    ).rejects.toThrow(/^A remote TrajectDB is off in local-only mode/u);
  });

  it("the memory proxy passes no prompt on to a remote model", async () => {
    const proxy = createMemoryRouterProxy({
      store: new InMemoryMemoryStore(),
      upstreamBaseUrl: REMOTE,
    });
    const { url } = await proxy.listen(0, "127.0.0.1");
    vi.unstubAllGlobals();
    const remote = vi.fn(fetch);
    const answer = await remote(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: Object.fromEntries([
        ["content-type", "application/json"],
        ...REQUIRED_TENANT_HEADERS.map((name) => [name, "a"]),
      ]),
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "SECRETWORD" }] }),
    });
    expect(answer.ok).toBe(false);
    expect(await answer.text()).toContain("OMEGA_LOCAL_ONLY");
    expect(send).not.toHaveBeenCalled();
    await proxy.close?.();
  });
});
