// Test plumbing for step 6: a server on 127.0.0.1 that speaks the OpenAI embeddings API
// (POST /v1/embeddings) the way Ollama does, and records what it received. The embedder under test,
// `createOpenAIEmbedder`, makes real HTTP requests to it.
//
// Its vectors are hand-made, not recorded from a model. Each number is 1 when the text uses a word
// of one concept in the table below, so any chunk or question gets a vector without a list of
// vectors, and two texts about the same things point the same way whatever words they use. A text
// that touches no concept gets the zero vector, which matches nothing; a real model gives every text
// some similarity to every other.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface StandInRequest {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: { model: string; input: string[] };
}

export interface EmbeddingsStandIn {
  /** `http://127.0.0.1:<port>`: append `/v1` for the embedder's `baseUrl`. */
  readonly url: string;
  readonly requests: readonly StandInRequest[];
  close(): Promise<void>;
}

/** One dimension per concept: the words that mean it. */
export const CONCEPTS: readonly (readonly string[])[] = [
  ["wifi", "network", "internet", "online"],
  ["oslo", "norway", "norwegian"],
  ["travel", "trip", "flight", "flights"],
  ["book", "booking", "reserve"],
  ["expense", "expenses", "spend", "cost"],
  ["approval", "approve", "sign"],
  ["remote", "remotely", "home"],
  ["password", "login", "locked"]
];

/** The hand-made vector of `text`, `dims` numbers long (768, the length of nomic-embed-text). */
export function conceptVector(text: string, dims = 768): number[] {
  const words = new Set(text.toLowerCase().match(/[a-z]+/g) ?? []);
  const vector = new Array<number>(dims).fill(0);
  CONCEPTS.forEach((synonyms, index) => {
    vector[index] = synonyms.some((word) => words.has(word)) ? 1 : 0;
  });
  return vector;
}

/** Start the stand-in on a free loopback port. */
export async function startEmbeddingsStandIn(dims = 768): Promise<EmbeddingsStandIn> {
  const requests: StandInRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/embeddings") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }));
        return;
      }
      const body = JSON.parse(raw) as StandInRequest["body"];
      requests.push({ path: req.url, authorization: req.headers.authorization, body });
      const data = body.input.map((text, index) => ({ object: "embedding", index, embedding: conceptVector(text, dims) }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data, model: body.model }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

/** Run `run` with a stand-in, and stop it afterwards. */
export async function withEmbeddingsStandIn<T>(run: (standIn: EmbeddingsStandIn) => Promise<T>): Promise<T> {
  const standIn = await startEmbeddingsStandIn();
  try {
    return await run(standIn);
  } finally {
    await standIn.close();
  }
}
