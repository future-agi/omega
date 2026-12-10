import { describe, expect, it } from "vitest";
import { describeLangGraph, langGraphStoreEmbed } from "./config.js";

const graphs = { agent: "./agent.py:graph" };
const index = { embed: "./fixture_embed.py:embed", dims: 2, fields: ["text"] };
const descriptor = { id: "agent", language: "python", module: "./agent.py", export: "graph" };

describe("LangGraph local semantic Store index metadata", () => {
  it("admits a Python selector with a deterministic local index without importing modules", () => {
    // These paths need not exist: describeLangGraph is declarations-only.
    expect(describeLangGraph({ graphs, store: { index } }, "langgraph.json")).toEqual([descriptor]);
  });

  it.each(["./embeddings.py:embed_é", "./mémoires/vecteurs.py:埋め込み"])("accepts Python Unicode embed identifiers: %s", (embed) => {
    expect(describeLangGraph({ graphs, store: { index: { ...index, embed } } }, "langgraph.json"))
      .toEqual([descriptor]);
  });

  it.each(['{"embed":"./fixture_embed.py:embed","dims":2.0,"fields":["text"]}', '{"embed":"./fixture_embed.py:embed","dims":2e0}'])(
    "admits integral JSON dims spellings the Python child also accepts: %s", (text) => {
      // JSON.parse makes 2.0 and 2e0 the safe integer 2; registry.py normalizes the same float to int.
      expect(describeLangGraph({ graphs, store: { index: JSON.parse(text) } }, "langgraph.json")).toEqual([descriptor]);
    });

  it.each([
    "./class.py:embed", "./pkg/async/fixture_embed.py:embed", "./fixture_embed.py:lambda",
    "./fixture_embed.py:None", "./__init__.py:embed", "./embeddings.py:\u037a"
  ])("rejects Python-keyword or non-module embed selectors the Python child refuses: %s", (embed) => {
    expect(() => describeLangGraph({ graphs, store: { index: { ...index, embed } } }, "langgraph.json")).toThrow(/store\.index/);
  });

  it("keeps the Python descriptor byte-identical when no index is configured", () => {
    expect(describeLangGraph({ graphs }, "langgraph.json")).toEqual([descriptor]);
  });

  it.each([
    null, [], "index", { index: null }, { index: [] },
    { index: { ...index, dims: 0 } }, { index: { ...index, dims: -2 } },
    { index: { ...index, dims: 1.5 } }, { index: { ...index, dims: true } },
    { index: { ...index, dims: "2" } }, { index: { embed: index.embed, fields: index.fields } },
    { index: { dims: 2, fields: index.fields } },
    { index: { ...index, embed: 42 } }, { index: { ...index, fields: "text" } },
    { index: { ...index, fields: [42] } }
  ])("rejects malformed store/index shape %# rather than claiming support", (store) => {
    expect(() => describeLangGraph({ graphs, store }, "langgraph.json")).toThrow();
  });

  it.each([
    ["an extra top-level Store key", { index, backend: "sqlite" }],
    ["an extra index key", { index: { ...index, distance_type: "cosine" } }]
  ])("rejects %s that the Python child also refuses", (_name, store) => {
    // Each case is otherwise valid: only the unknown-key checks reject it.
    expect(describeLangGraph({ graphs, store: { index } }, "langgraph.json")).toEqual([descriptor]);
    expect(() => describeLangGraph({ graphs, store }, "langgraph.json")).toThrow(/store\.index/);
  });

  it.each([
    "../fixture_embed.py:embed", "./nested/../../fixture_embed.py:embed",
    "/outside/fixture_embed.py:embed", "C:/outside/fixture_embed.py:embed",
    "./linked\\fixture_embed.py:embed", "https://example.invalid/embed.py:embed",
    "./fixture_embed.py:", "./fixture_embed.py", "./fixture_embed.py:embed:other"
  ])("rejects unsafe or malformed embed location %s", (embed) => {
    expect(() => describeLangGraph({ graphs, store: { index: { ...index, embed } } }, "langgraph.json")).toThrow();
  });

  // Each RED catches the refusal and asserts on it, so a failure names the assertion rather than a crash.
  const embedOutcome = (embed: unknown): { readonly value?: string; readonly refusal?: string } => {
    try { return { value: langGraphStoreEmbed({ index: { ...index, embed } }) }; }
    catch (error) { return { refusal: String(error) }; }
  };

  it("STUDIO-EMBED-PROVIDER-ACCEPTED: a provider:model string is a valid store.index.embed", () => {
    const embed = "openai:text-embedding-3-small";
    const outcome = embedOutcome(embed);
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.value).toBe(embed);
    expect(describeLangGraph({ graphs, store: { index: { ...index, embed } } }, "langgraph.json")).toEqual([descriptor]);
  });

  it("STUDIO-EMBED-PATH-NORMALISED: a path without ./ is the same path with ./", () => {
    const outcome = embedOutcome("pkg/vectors.py:embed");
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.value).toBe("./pkg/vectors.py:embed");
    expect(embedOutcome("fixture_embed.py:embed").value).toBe("./fixture_embed.py:embed");
  });

  it.each([
    "openai:", "OpenAI:x", "openai:text embedding", "openai:text\tembedding", " openai:x", ":model", "openai",
    "../x.py:f", `openai:${"m".repeat(257)}`, `${"p".repeat(65)}:model`, "1openai:model"
  ])("STUDIO-EMBED-PROVIDER-BAD-REFUSED: %j is refused", (embed) => {
    expect(embedOutcome(embed).refusal).toMatch(/store\.index/);
    expect(() => describeLangGraph({ graphs, store: { index: { ...index, embed } } }, "langgraph.json")).toThrow(/store\.index/);
  });

  it("keeps the local ./path.py:function form byte-identical", () => {
    expect(embedOutcome("./fixture_embed.py:embed").value).toBe("./fixture_embed.py:embed");
  });

  it("admits store.index together with a valid store.ttl, like the Python child", () => {
    expect(describeLangGraph({ graphs, store: { index, ttl: { default_ttl: 30, refresh_on_read: true } } }, "langgraph.json"))
      .toEqual([descriptor]);
    expect(() => describeLangGraph({ graphs, store: { index, ttl: { default_ttl: 0 } } }, "langgraph.json")).toThrow(/store\.index/);
    expect(() => describeLangGraph({ graphs, store: { index, ttl: { default_ttl: 0 } } }, "langgraph.json")).toThrow(/store\.ttl/);
  });

  it("admits Store settings for Python { path, description } graph objects as for string selectors", () => {
    const objects = { agent: { path: "./agent.py:graph", description: "Searches notes." } };
    const described = { ...descriptor, description: "Searches notes." };
    expect(describeLangGraph({ graphs: objects, store: { index } }, "langgraph.json")).toEqual([described]);
    expect(describeLangGraph({ graphs: objects, store: { ttl: { default_ttl: 30 } } }, "langgraph.json")).toEqual([described]);
    expect(() => describeLangGraph({ graphs: { agent: { path: "./agent.js:graph" } }, store: { index } }, "langgraph.json"))
      .toThrow(/store/i);
  });

  it("still refuses the same Store setting for JavaScript selectors", () => {
    expect(() => describeLangGraph({ graphs: { agent: "./agent.js:graph" }, store: { index } }, "langgraph.json"))
      .toThrow(/store/i);
  });
});
