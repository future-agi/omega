/**
 * What the keyed calls beside the model providers say when their server repeats the key: embeddings, speech, images,
 * sound and video, a deployment list, and the exchange of a key for a token. The keys here have no known shape.
 */
import { generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { createAzureOpenAIEmbedder } from "./azure-openai-embedder.js";
import {
  ChatCompletionsCompatibleProvider,
  createBedrockEmbedder,
  createCloudflareEmbedder,
  createCohereChatProvider,
  createOllamaChatProvider,
  createCohereEmbedder,
  createGeminiEmbedder,
  createNomicEmbedder,
  createOmegaOpenAISpeechProvider,
  createOpenAIEmbedder,
  createSapAiCoreChatProvider,
  createVoyageEmbedder,
  createWatsonxChatProvider,
  createWatsonxEmbedder,
} from "./index.js";
import { createOmegaGoogleSpeechProvider } from "./speech-google.js";
import type { ModelProvider } from "./types.js";
import { createServiceAccountTokenSource } from "./vertex-auth.js";
import { createVertexEmbedder } from "./vertex-embedder.js";
import { createVertexImagenProvider } from "./vertex-imagen.js";
import { createVertexTtsProvider } from "./vertex-tts.js";
import { createVertexVeoProvider } from "./vertex-veo.js";

const KEY = ["made", "up", "value", "0123456789"].join("");
const ESCAPED = `\\u006d${KEY.slice(1)}`;
const TOKEN = async (): Promise<string> => KEY;
const VERTEX = {
  project: "p",
  location: "us-central1",
  serviceAccount: { client_email: "a@example.test", private_key: "" },
  tokenSource: TOKEN,
};

/** A call that fails with what its server said: the reason, or the error itself. */
type Call = (fetchImpl: typeof fetch) => Promise<unknown>;
interface Embeds {
  embed(text: string): Promise<unknown>;
}
interface EmbedderCommon {
  readonly fetch: typeof fetch;
  readonly onFallback: (reason: string) => void;
}
const embeds =
  (make: (common: EmbedderCommon) => Embeds): Call =>
  async (fetchImpl) => {
    const reasons: string[] = [];
    await make({ fetch: fetchImpl, onFallback: (reason) => reasons.push(reason) }).embed("hi");
    expect(reasons).toHaveLength(1);
    return reasons[0];
  };
const throws =
  (call: (fetchImpl: typeof fetch) => Promise<unknown>): Call =>
  async (fetchImpl) => {
    try {
      await call(fetchImpl);
    } catch (error) {
      return error;
    }
    throw new Error("the call did not fail");
  };
const asks = (provider: ModelProvider): Promise<unknown> =>
  provider.generate({
    agent: { id: "a", name: "A", instructions: "Answer.", model: "m", tools: [] },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  });
const openAiSpeech = (fetchImpl: typeof fetch) =>
  createOmegaOpenAISpeechProvider({
    baseUrl: "https://r.example.test/v1",
    apiKey: KEY,
    fetch: fetchImpl,
  });
const googleSpeech = (fetchImpl: typeof fetch) =>
  createOmegaGoogleSpeechProvider({ project: "p", tokenSource: TOKEN, fetch: fetchImpl });
const veo = (fetchImpl: typeof fetch) =>
  createVertexVeoProvider({
    ...VERTEX,
    model: "veo",
    sleep: async () => undefined,
    fetch: fetchImpl,
  }).generateVideo("a tree");

const ROUTES: Readonly<Record<string, Call>> = {
  "OpenAI embeddings": embeds((common) => createOpenAIEmbedder({ apiKey: KEY, ...common })),
  "Gemini embeddings": embeds((common) => createGeminiEmbedder({ apiKey: KEY, ...common })),
  "Cohere embeddings": embeds((common) => createCohereEmbedder({ apiKey: KEY, ...common })),
  "Voyage embeddings": embeds((common) => createVoyageEmbedder({ apiKey: KEY, ...common })),
  "Nomic embeddings": embeds((common) => createNomicEmbedder({ apiKey: KEY, ...common })),
  "Cloudflare embeddings": embeds((common) =>
    createCloudflareEmbedder({ apiToken: KEY, accountId: "a", ...common }),
  ),
  "Azure OpenAI embeddings": embeds((common) =>
    createAzureOpenAIEmbedder({
      endpoint: "https://r.example.test",
      deployment: "text-embedding-3-small",
      dimensions: 8,
      apiKey: KEY,
      ...common,
    }),
  ),
  "Bedrock embeddings": embeds((common) =>
    createBedrockEmbedder({ apiKey: KEY, region: "us-east-1", ...common }),
  ),
  "Vertex AI embeddings": embeds((common) =>
    createVertexEmbedder({ project: "p", dimensions: 8, getToken: TOKEN, ...common }),
  ),
  "OpenAI transcription": throws((fetchImpl) =>
    openAiSpeech(fetchImpl).transcribe({ audio: new Uint8Array(4) }),
  ),
  "Google transcription": throws((fetchImpl) =>
    googleSpeech(fetchImpl).transcribe({ audio: new Uint8Array(4) }),
  ),
  "Google synthesis": throws((fetchImpl) => googleSpeech(fetchImpl).synthesize({ text: "hi" })),
  "Imagen on Vertex AI": throws((fetchImpl) =>
    createVertexImagenProvider({ ...VERTEX, model: "imagen", fetch: fetchImpl }).generateImages(
      "a tree",
    ),
  ),
  "Cloud Text-to-Speech": throws((fetchImpl) =>
    createVertexTtsProvider({ ...VERTEX, fetch: fetchImpl }).generateAudio("hi"),
  ),
  "Lyria on Vertex AI": throws((fetchImpl) =>
    createVertexTtsProvider({ ...VERTEX, fetch: fetchImpl }).generateAudio("hi", { kind: "music" }),
  ),
  "Veo on Vertex AI, start": throws(veo),
  "Veo on Vertex AI, poll": throws((fetchImpl) =>
    veo(async (input, init) =>
      String(input).endsWith(":predictLongRunning")
        ? Response.json({ name: "operations/1" })
        : fetchImpl(input, init),
    ),
  ),
};

/** Everything an error holds: its message, stack, cause and hidden fields. */
const all = (value: unknown): string => inspect(value, { depth: null, showHidden: true });
const hidden = (said: unknown): void => {
  // Not even the start of it, which a cut could leave.
  expect(all(said)).not.toContain(KEY.slice(0, 6));
  expect(all(said)).not.toContain(ESCAPED.slice(0, 9));
};

describe.each(Object.entries(ROUTES))("a server that repeats the key, %s", (_name, call) => {
  it.each([KEY, ESCAPED])("a refusal with %s", async (written) => {
    const body = `{"message":"the value ${written} is not allowed here"}`;
    const said = await call(async () => new Response(body, { status: 400 }));
    hidden(said);
    expect(all(said)).toContain("the value [redacted] is not allowed here");
    expect(all(said)).toContain("400");
  });

  it("a refusal that is cut inside the key", async () => {
    for (const before of [190, 195, 490, 495]) {
      hidden(await call(async () => new Response("x".repeat(before) + KEY, { status: 400 })));
    }
  });

  it("an answer that is not JSON", async () => {
    const said = await call(async () => new Response(`${KEY} is what came`));
    hidden(said);
    expect(all(said)).toContain("not valid JSON");
  });
});

it("speech synthesis, whole and streamed", async () => {
  const answer: typeof fetch = async () => new Response(`no: ${KEY}, ${ESCAPED}`, { status: 401 });
  const whole = await throws((fetchImpl) => openAiSpeech(fetchImpl).synthesize({ text: "hi" }))(
    answer,
  );
  const streamed = await throws(async (fetchImpl) => {
    for await (const event of openAiSpeech(fetchImpl).synthesizeStream!({ text: "hi" })) void event;
  })(answer);
  for (const said of [whole, streamed]) {
    hidden(said);
    expect((said as Error).message).toContain("401 no: [redacted], [redacted]");
  }
});

it("failures that come with status 200", async () => {
  const words = `the value ${KEY} is not allowed here`;
  const said = [
    await ROUTES["Cloudflare embeddings"]!(async () =>
      Response.json({ success: false, errors: [{ code: 1, message: words }] }),
    ),
    await ROUTES["Vertex AI embeddings"]!(async () => Response.json({ error: { message: words } })),
    await ROUTES["Veo on Vertex AI, poll"]!(async () =>
      Response.json({ error: { message: words } }),
    ),
    await ROUTES["Veo on Vertex AI, poll"]!(async () =>
      Response.json({
        done: true,
        response: { raiMediaFilteredCount: 1, raiMediaFilteredReasons: [words] },
      }),
    ),
  ];
  for (const one of said) {
    hidden(one);
    expect(all(one)).toContain("the value [redacted] is not allowed here");
  }
});

it("the list of SAP AI Core deployments", async () => {
  for (const written of [KEY, ESCAPED]) {
    const said = await throws((fetchImpl) =>
      asks(
        createSapAiCoreChatProvider({
          model: "m",
          apiUrl: "https://r.example.test",
          token: () => KEY,
          fetch: fetchImpl,
        }),
      ),
    )(async () => new Response(`the value ${written} is not allowed here`, { status: 403 }));
    hidden(said);
    expect((said as Error).message).toContain("the value [redacted] is not allowed here");
  }
});

describe("the exchange of a key for a token, whose key is in the body", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const EXCHANGES: Readonly<Record<string, Call>> = {
    "SAP AI Core": throws((fetchImpl) =>
      asks(
        createSapAiCoreChatProvider({
          model: "m",
          deploymentId: "d1",
          serviceKey: {
            clientid: "id",
            clientsecret: KEY,
            url: "https://auth.example.test",
            serviceurls: { AI_API_URL: "https://r.example.test" },
          },
          fetch: fetchImpl,
        }),
      ),
    ),
    "IBM Cloud": throws((fetchImpl) =>
      asks(
        createWatsonxChatProvider({ model: "m", projectId: "p", apiKey: KEY, fetch: fetchImpl }),
      ),
    ),
    "IBM Cloud, embeddings": embeds((common) =>
      createWatsonxEmbedder({ apiKey: KEY, projectId: "p", ...common }),
    ),
  };

  it.each(Object.entries(EXCHANGES))("%s", async (_name, call) => {
    for (const written of [KEY, ESCAPED]) {
      const body = `{"message":"the value ${written} is not allowed here"}`;
      hidden(await call(async () => new Response(body, { status: 400 })));
      hidden(await call(async () => new Response(`${written} is what came`)));
    }
  });

  it("Google", async () => {
    const source = createServiceAccountTokenSource(
      {
        client_email: "a@example.test",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      },
      {
        fetch: async (_input, init) => {
          const sent = new URLSearchParams(String(init?.body)).get("assertion")!;
          return new Response(`{"error":"\\u0065${sent.slice(1)}", "again":"${sent}"}`, {
            status: 400,
          });
        },
      },
    );
    const said = await source().catch((error: unknown) => error);
    // A signed statement starts with `eyJ`, and its three parts are parted by dots.
    expect(all(said)).not.toMatch(/yJ[\w-]+\.[\w-]+/);
  });
});

it("embeddings by watsonx, whose bearer comes from the exchange", async () => {
  for (const written of [KEY, ESCAPED]) {
    const said = await embeds((common) =>
      createWatsonxEmbedder({ apiKey: "another-made-up-value", projectId: "p", ...common }),
    )(async (input) =>
      String(input).includes("/identity/token")
        ? Response.json({ access_token: KEY, expires_in: 3600 })
        : new Response(`the value ${written} is not allowed here`, { status: 400 }),
    );
    hidden(said);
    expect(said).toContain("the value [redacted] is not allowed here");
  }
});

describe("a key that no header can hold", () => {
  const broken = `${KEY}\nsecond-line-of-it`;
  const calls: Readonly<Record<string, Call>> = {
    "Chat Completions": throws((fetchImpl) =>
      asks(
        new ChatCompletionsCompatibleProvider({
          id: "r",
          model: "m",
          baseUrl: "https://r.example.test/v1",
          apiKey: broken,
          fetch: fetchImpl,
        }),
      ),
    ),
    Cohere: throws((fetchImpl) =>
      asks(createCohereChatProvider({ model: "m", apiKey: broken, fetch: fetchImpl })),
    ),
    Ollama: throws((fetchImpl) =>
      asks(createOllamaChatProvider({ model: "m", apiKey: broken, fetch: fetchImpl })),
    ),
    "OpenAI embeddings": embeds((common) => createOpenAIEmbedder({ apiKey: broken, ...common })),
    "OpenAI speech": throws((fetchImpl) =>
      createOmegaOpenAISpeechProvider({
        baseUrl: "https://r.example.test/v1",
        apiKey: broken,
        fetch: fetchImpl,
      }).synthesize({ text: "hi" }),
    ),
    "SAP AI Core deployments": throws((fetchImpl) =>
      asks(
        createSapAiCoreChatProvider({
          model: "m",
          apiUrl: "https://r.example.test",
          token: () => broken,
          fetch: fetchImpl,
        }),
      ),
    ),
  };

  // Nothing is sent: the headers cannot be made.
  it.each(Object.entries(calls))("%s", async (_name, call) => {
    for (const send of [globalThis.fetch, ((input, init) => fetch(input, init)) as typeof fetch]) {
      const said = await call(send);
      hidden(said);
      expect(all(said)).not.toContain("second-line");
      expect(all(said)).toMatch(/\[redacted\].* invalid header value/s);
    }
  });
});

it("the project that pays stays readable, unlike the key", async () => {
  const said = await throws((fetchImpl) =>
    createVertexTtsProvider({
      ...VERTEX,
      project: "billed-project-1",
      fetch: fetchImpl,
    }).generateAudio("hi"),
  )(
    async () =>
      new Response(`API has not been used in project billed-project-1, key ${KEY}`, {
        status: 403,
      }),
  );
  expect(all(said)).toContain("in project billed-project-1, key [redacted]");
});

it("the code of a failed connection stays, even when a header has the same value", async () => {
  const provider = new ChatCompletionsCompatibleProvider({
    id: "r",
    model: "m",
    baseUrl: "https://r.example.test/v1",
    apiKey: "ECONNREFUSED",
    fetch: async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
    },
  });
  const error = await asks(provider).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ cause: { code: "ECONNREFUSED", message: "connect [redacted]" } });
});
