/** @module nav/integrations: the Integrations tab (spec 2.6, owner amendment A2's per-backend pages, CR1, A4.4). */
import { tab, under } from "./_lib.mjs";

/** Memory backends by family (docs/memory/16-backends.md 16.2-16.4), one page each (A2). */
const BACKENDS = {
  "Relational and SQL": ["pgvector", "supabase", "sqlite-vector", "mysql"],
  "Vector databases": ["qdrant", "chroma", "weaviate", "milvus", "lancedb", "faiss"],
  "Search engines": ["elasticsearch", "opensearch"],
  "Key-value and document": ["redis", "mongodb", "cassandra", "dynamodb"],
  "Graph databases": ["neo4j", "falkordb", "memgraph", "hydradb", "kuzu", "kuzu-local", "neptune", "neptune-analytics"],
  "Managed vector services": [
    ...["pinecone", "turbopuffer", "upstash-vector", "azure-ai-search"],
    ...["databricks-vector-search", "vertex-vector-search", "s3-vectors", "mochow"]
  ]
};

export const INTEGRATIONS = tab("Integrations", [
  { title: "Overview", items: [{ page: "integrations/index", title: "All integrations" }, "integrations/by-vendor"] },
  {
    title: "Model providers",
    items: under("integrations/models/", [
      ["index", "Provider matrix"],
      ...["openai", "anthropic", "google-gemini", "vertex-ai", "azure-openai", "groq", "openrouter", "xai", "deepseek", "mistral"],
      ...["openai-compatible", "scripted-and-echo", "bring-your-own-provider"],
      ["bring-your-own-provider-options", "Provider adapter options"],
      ["media-generation", "Media generation (Vertex AI)"],
      "*"
    ])
  },
  {
    title: "More model providers",
    items: under("integrations/models/", ["ai21", "alibaba-qwen", "amazon-nova", "baseten", "cerebras", "cloudflare-workers-ai", "crusoe", "databricks", "digitalocean-gradient", "fireworks", "hugging-face", "minimax", "modelscope", "moonshot", "nebius", "nvidia-nim", "oci-generative-ai", "perplexity", "sarvam", "siliconflow", "snowflake-cortex", "together", "upstage", "volcengine-ark", "z-ai"])
  },
  {
    title: "Local model runtimes",
    items: under("integrations/models/", ["llama-cpp", "lm-studio", "localai", "tgi", "vllm", "xinference"])
  },
  {
    title: "Tools & MCP",
    items: [
      ...under("integrations/tools/", [
        ["index", "Tool sources"],
        "mcp",
        ["mcp-catalog", "MCP server catalog"],
        ["mcp-input-rounds", "MCP input rounds"],
        ["mcp-limits", "MCP limits"],
        ["mcp-server", "Serve tools over MCP"],
        "remote-mcp-console",
        ...["openapi", "built-in-toolkit", "web-search", "browser"],
        ["serpapi-and-serper", "SerpAPI and Serper"],
        ["browser-options", "Browser options"],
        ["built-in-toolkit-options", "Built-in toolkit options"],
        ["artifact-service", "Artifact service"],
        "browser-sessions",
        "computer-use",
        ["computer-use-options", "Computer use options"],
        ...["skills", "code-workers"],
        ["code-workers-options", "Code worker options"],
        ...["sandboxes", "hosted-sandboxes", "*"]
      ]),
      "integrations/plugins-and-packs"
    ]
  },
  {
    title: "Memory backends",
    items: [
      { page: "integrations/memory/index", title: "Backend matrix" },
      ...Object.entries(BACKENDS).map(([title, slugs]) => ({ title, items: under("integrations/memory/", slugs) })),
      "integrations/memory/custom-backend",
      "integrations/memory/*"
    ]
  },
  { title: "Channels", items: under("integrations/channels/", [["gateway", "Gateway"], "slack", "whatsapp", "telegram", "gmail", "signed-webhooks", "*"]) },
  {
    title: "Voice & realtime",
    items: under("integrations/realtime/", [
      ["voice", "Voice"],
      "realtime-rooms",
      ["realtime-rooms-options", "Realtime room options"],
      ...["transports", "live-conversation", "replay", "*"]
    ])
  },
  { title: "Protocols & runtimes", items: under("integrations/protocols/", [
      ["a2a", "A2A"],
      ["a2a-options", "A2A options"],
      "runtime-adapters",
      ["runtime-adapters-options", "Runtime adapter options"],
      "workflow-runtime-providers",
      ["workflow-runtime-providers-options", "Workflow runtime provider options"],
      "*"
    ]) },
  { title: "Observability", items: under("integrations/observability/", ["otlp", "langfuse", ["otel-collector", "OpenTelemetry Collector"], "futureagi", "*"]) },
  { title: "Robotics", items: under("integrations/robotics/", [["ros2", "ROS 2"], ["ros2-options", "ROS 2 options"], "*"]) },
  { title: "Other integrations", items: ["integrations/*"] }
]);
