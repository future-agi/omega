import type { JsonObject, JsonValue, ToolAnnotations, ToolDefinition } from "@omega/core";

/** Structural retriever contract; no LangChain import or peer installation is needed. */
export interface LangChainRetrieverLike {
  /** Retrieve documents for a query, forwarding the run's cancellation signal. */
  invoke(query: string, config?: { signal?: AbortSignal | undefined }): Promise<{ pageContent: string; metadata?: Record<string, unknown> }[]>;
}

/** Tool identity, result limits and behavior hints for a wrapped retriever. */
export interface LangChainRetrieverOptions {
  /** Non-blank tool name, unique within the registry. */
  name: string;
  /** Description of the tool and its query input, sent to the model. */
  description: string;
  /** Maximum returned documents, a nonnegative safe integer; defaults to 4. */
  maxDocuments?: number;
  /** Maximum UTF-16 code units per document, a nonnegative safe integer; defaults to 4000. */
  maxCharsPerDocument?: number;
  /** Override behavior hints, including the default readOnly: true. */
  annotations?: ToolAnnotations;
}

/** Synchronously wrap a retriever; invocation errors propagate and unserialisable metadata is omitted. */
export function fromLangChainRetriever(
  retriever: LangChainRetrieverLike,
  options: LangChainRetrieverOptions
): ToolDefinition {
  const { name, description, maxDocuments = 4, maxCharsPerDocument = 4000 } = options;
  if (typeof name !== "string" || !name.trim()) throw new TypeError("Retriever name must be a non-blank string");
  for (const [key, value] of Object.entries({ maxDocuments, maxCharsPerDocument })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${key} must be a nonnegative safe integer`);
  }
  return {
    name, description,
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description } },
      required: ["query"], additionalProperties: false
    },
    annotations: { readOnly: true, ...(Object.hasOwn(options, "annotations") ? options.annotations : undefined) },
    async execute({ query }, context): Promise<JsonValue> {
      if (typeof query !== "string" || !query.trim()) throw new TypeError("Retriever query must be a non-blank string");
      const documents = await retriever.invoke(query, { signal: context.signal });
      return {
        documents: documents.slice(0, maxDocuments).map(({ pageContent, metadata }) => {
          const document: JsonObject = { content: pageContent.slice(0, maxCharsPerDocument) };
          if (pageContent.length > maxCharsPerDocument) document.truncated = true;
          if (metadata !== undefined) {
            try {
              document.metadata = JSON.parse(JSON.stringify(metadata)) as JsonValue;
            } catch {
              document.metadataDropped = true;
            }
          }
          return document;
        })
      };
    }
  };
}
