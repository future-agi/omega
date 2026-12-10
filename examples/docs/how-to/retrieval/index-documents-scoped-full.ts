import { indexDocuments, InMemoryRecordManager, InMemoryVectorStore, type Doc } from "@omega/core";

export async function main(embedder: ConstructorParameters<typeof InMemoryVectorStore>[0]["embedder"]) {
  let time = 0;
  const records = new InMemoryRecordManager({ namespace: "docs", clock: () => time });
  const vectors = new InMemoryVectorStore({ embedder });
  const options = { cleanup: "scoped_full", sourceIdKey: "source", batchSize: 50, cleanupBatchSize: 500 } as const;

  async function* pages(): AsyncGenerator<Doc> {
    yield { pageContent: "Refunds take five days.", metadata: { source: "faq" } };
    yield { pageContent: "Orders ship in two days.", metadata: { source: "shipping" } };
  }
  const first = await indexDocuments(pages(), records, vectors, options);

  time += 1; // a later run: the faq page changed and the shipping page is not in this batch
  const second = await indexDocuments([{ pageContent: "Refunds take three days.", metadata: { source: "faq" } }], records, vectors, options);
  return { first, second };
}
