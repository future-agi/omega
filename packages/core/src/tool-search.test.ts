import { describe, expect, it } from "vitest";
import { createToolSearchTool, searchTools } from "./tool-search.js";

const TOOLS = [
  { name: "file_read", description: "read a file from disk" },
  { name: "web_search", description: "search the web for information" },
  { name: "terminal_exec", description: "run a shell command" },
  { name: "file_write", description: "write a file to disk" },
];

describe("searchTools (RSI-built tool discovery)", () => {
  it("ranks by relevance — name weighted over description", () => {
    const r = searchTools(TOOLS, "read a file");
    expect(r[0]?.name).toBe("file_read");
    expect(r[0]!.score).toBeGreaterThanOrEqual(r[1]?.score ?? 0);
  });

  it("honors the limit", () => {
    const r = searchTools(TOOLS, "search the web", { limit: 1 });
    expect(r).toHaveLength(1);
    expect(r[0]?.name).toBe("web_search");
  });

  it("matches across name + description (shell command -> terminal_exec)", () => {
    expect(searchTools(TOOLS, "shell command run")[0]?.name).toBe("terminal_exec");
  });

  it("is fail-soft: empty query, empty tools, odd input never throw", () => {
    expect(searchTools(TOOLS, "")).toEqual([]);
    expect(searchTools([], "anything")).toEqual([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(searchTools(null as any, "x")).toEqual([]);
    expect(searchTools(TOOLS, "read", { limit: 0 })).toEqual([]);
    expect(searchTools(TOOLS, "file", { limit: Infinity }).length).toBeGreaterThan(1);
  });
});

describe("createToolSearchTool (agent-callable wrapper)", () => {
  const tool = createToolSearchTool(TOOLS);

  it("is a well-formed read-only ToolDefinition named tool_search", () => {
    expect(tool.name).toBe("tool_search");
    expect(tool.annotations?.readOnly).toBe(true);
    // `names` alone is a valid call: exact loads need no free-text query.
    expect((tool.inputSchema as { required?: unknown }).required).toBeUndefined();
  });

  it("executes searchTools over the provided tools and returns ranked results", async () => {
    const out = (await tool.execute({ query: "read a file" }, {} as never)) as {
      ok: boolean;
      count: number;
      results: { name: string }[];
    };
    expect(out.ok).toBe(true);
    expect(out.results[0]?.name).toBe("file_read");
    expect(out.count).toBe(out.results.length);
  });

  it("honors limit and is fail-soft on empty query", async () => {
    const limited = (await tool.execute({ query: "search the web", limit: 1 }, {} as never)) as {
      results: unknown[];
    };
    expect(limited.results).toHaveLength(1);
    const empty = (await tool.execute({ query: "" }, {} as never)) as { results: unknown[] };
    expect(empty.results).toEqual([]);
  });
});

describe("createToolSearchTool full definitions (deferred-tool discovery)", () => {
  const SCHEMA = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
  const DEFINED = [
    { name: "file_read", description: "read a file from disk", inputSchema: SCHEMA },
    { name: "safety_status", description: "report the approval and sandbox posture", inputSchema: { type: "object" } },
    { name: "browser_open", description: "open a web page in a real browser" },
  ];

  it("returns each match's description and input schema so the model can call a deferred tool", async () => {
    const tool = createToolSearchTool(DEFINED);
    const out = (await tool.execute({ query: "sandbox approval posture" }, {} as never)) as {
      results: { name: string; description?: string; inputSchema?: unknown }[];
    };
    expect(out.results[0]).toMatchObject({
      name: "safety_status",
      description: "report the approval and sandbox posture",
      inputSchema: { type: "object" },
    });
    // A searchable entry without a schema still reports name/description, never an invented schema.
    const browser = (await tool.execute({ query: "browser" }, {} as never)) as { results: Record<string, unknown>[] };
    expect(browser.results[0]).toMatchObject({ name: "browser_open" });
    expect(browser.results[0]).not.toHaveProperty("inputSchema");
  });

  it("loads exact names first and ignores names that are not searchable", async () => {
    const tool = createToolSearchTool(DEFINED);
    const out = (await tool.execute({ query: "disk", names: ["safety_status", "no_such_tool"] }, {} as never)) as {
      results: { name: string }[];
    };
    expect(out.results.map((result) => result.name)).toEqual(["safety_status", "file_read"]);
  });

  it("returns full definitions for tools registered AFTER the tool was created", async () => {
    // Hosts append late-bound tools (status organs, memory, session search) to the live index array
    // after `tool_search` exists. Their free-text matches must carry definitions too.
    const live = [...DEFINED];
    const tool = createToolSearchTool(live);
    live.push({ name: "tooling_status", description: "report tooling and MCP posture", inputSchema: { type: "object", properties: {} } });
    const out = (await tool.execute({ query: "tooling posture" }, {} as never)) as {
      results: { name: string; description?: string; inputSchema?: unknown }[];
    };
    expect(out.results.find((result) => result.name === "tooling_status")).toMatchObject({
      description: "report tooling and MCP posture",
      inputSchema: { type: "object", properties: {} },
    });
  });

  it("accepts an exact `names` load with no query", async () => {
    const tool = createToolSearchTool(DEFINED);
    const out = (await tool.execute({ names: ["safety_status"] }, {} as never)) as {
      results: { name: string; inputSchema?: unknown }[];
    };
    expect(out.results).toEqual([expect.objectContaining({ name: "safety_status", inputSchema: { type: "object" } })]);
  });

  it("honours a host description and default limit", async () => {
    const tool = createToolSearchTool(DEFINED, { description: "HOST COPY", defaultLimit: 1 });
    expect(tool.description).toBe("HOST COPY");
    const out = (await tool.execute({ query: "file browser sandbox" }, {} as never)) as { results: unknown[] };
    expect(out.results).toHaveLength(1);
  });
});

describe("searchTools weighs a query word by its rarity (SW-TOOLS-02)", () => {
  // A long description full of "the", "a" and "in" used to outrank the tool named for the task, because every
  // substring occurrence counted: the chat's query "count the words in a text" ranked browser_open first.
  const LONG = Array.from({ length: 12 }, () => "Open the page in a browser tab and read the text of the page in a way the agent can use.").join(" ");
  const SET = [
    { name: "browser_open", description: LONG },
    { name: "web_fetch", description: `Fetch a URL and return the text of the page. ${LONG}` },
    { name: "count_words", description: "Count the words in a text", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { name: "file_read", description: "read a file from disk" }
  ];

  it("ranks the tool named for the task first, whatever the filler words in long descriptions", () => {
    expect(searchTools(SET, "count the words in a text")[0]?.name).toBe("count_words");
  });

  it("a rare query word outweighs a common one: 'log errors' ranks count_errors over fetch_log", () => {
    const catalog = [
      { name: "fetch_log", description: "Fetch the log of a service." },
      { name: "count_errors", description: "Count ERROR lines in a log." },
      { name: "page_oncall", description: "Page the on-call engineer." }
    ];
    expect(searchTools(catalog, "log errors").map((r) => r.name)).toEqual(["count_errors", "fetch_log"]);
  });

  it("matches argument names, and a 4+ letter word as the start of a word", () => {
    expect(searchTools(SET, "text")[0]?.name).toBe("count_words");
    expect(searchTools([{ name: "web_lookup", description: "searching the web" }], "search")[0]?.name).toBe("web_lookup");
    expect(searchTools([{ name: "readme", description: "x" }], "rea")).toEqual([]);
  });
});
