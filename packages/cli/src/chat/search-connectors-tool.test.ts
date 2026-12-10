import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { builtInToolIdentity, type JsonObject } from "@omega/core";
import { discoverPlatformAgentTools } from "../agent-platform-tools.js";
import { CONNECTOR_CATALOG } from "./connector-recipes.generated.js";
import { createSearchConnectorsTool, type SearchConnectorEntry } from "./search-connectors-tool.js";

const fixture: readonly SearchConnectorEntry[] = [
  { id: "code", label: "Code Host", summary: "Repositories and reviews", auth: "api_key", tools: ["List_Issues"] },
  { id: "mail", label: "Mailbox", summary: "Repository notifications", auth: "oauth", tools: ["send_mail"] },
  { id: "files", label: "Filesystem", summary: "Local documents", auth: "none" },
  { id: "sms", label: "SMS", summary: "Text messages", auth: "local-setup" }
];
type Result = { id: string; name: string; description: string; auth: string; connectHint: string; tools?: string[] };
async function search(input: JsonObject, entries: readonly SearchConnectorEntry[] = fixture): Promise<Result[]> {
  const output = await createSearchConnectorsTool(() => entries).execute(input, {} as never);
  expect(output).toMatchObject({ ok: true });
  return (output as unknown as { results: Result[] }).results;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network forbidden"); }));
});
afterEach(() => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.doUnmock("./connector-recipes.generated.js");
});

describe("search_connectors offline discovery", () => {
  it.each([
    ["cOdE hOsT", ["code"]],
    ["NOTIFICATIONS", ["mail"]],
    ["lIsT_iSsUeS", ["code"]],
    ["FILES", ["files"]],
    ["  CODE   reviews \n", ["code"]],
    ["code list_issues", ["code"]],
    ["code notifications", []],
    ["not-in-the-registry", []]
  ])("matches name, description, id and recorded tool names for %s", async (query, ids) => {
    expect((await search({ query })).map((entry) => entry.id)).toEqual(ids);
  });

  it("ranks exact names, exact tools, name prefixes, name substrings, then descriptions", async () => {
    const entries: SearchConnectorEntry[] = [
      { id: "description", label: "Docs", summary: "Needle", auth: "none" },
      { id: "substring", label: "A needle guide", summary: "", auth: "none" },
      { id: "prefix", label: "Needle guide", summary: "", auth: "none" },
      { id: "tool", label: "Tools", summary: "", auth: "none", tools: ["NEEDLE"] },
      { id: "exact", label: "Needle", summary: "", auth: "none" }
    ];
    expect((await search({ query: "needle" }, entries)).map((entry) => entry.id))
      .toEqual(["exact", "tool", "prefix", "substring", "description"]);
  });

  it("uses ascending id for ties independently of registry order", async () => {
    const entries = ["z", "a", "m"].map((id) => ({ id, label: id, summary: "match", auth: "none" as const }));
    expect((await search({ query: "match" }, entries)).map((entry) => entry.id)).toEqual(["a", "m", "z"]);
    expect(await search({ query: "match" }, entries)).toEqual(await search({ query: "match" }, [...entries].reverse()));
  });

  it("ranks before capping, defaults to 10, honors smaller limits and clamps to 25", async () => {
    const entries: SearchConnectorEntry[] = Array.from({ length: 40 }, (_, i) => ({
      id: `connector-${String(i).padStart(2, "0")}`, label: `Connector ${i}`, summary: "match", auth: "none"
    }));
    entries.push({ id: "match", label: "Match", summary: "", auth: "none" });
    const results = await search({ query: "match" }, entries);
    expect(results).toHaveLength(10);
    expect(results[0]?.id).toBe("match");
    expect(await search({ query: "match", limit: 2 }, entries)).toHaveLength(2);
    expect(await search({ query: "match", limit: 25 }, entries)).toHaveLength(25);
    expect(await search({ query: "match", limit: 1000 }, entries)).toHaveLength(25);
    expect(entries[0]?.id).toBe("connector-00");
  });

  it("projects the exact public shape, normalizes auth and uses the existing /connect command", async () => {
    expect(await search({ query: "code" })).toEqual([{
      id: "code", name: "Code Host", description: "Repositories and reviews", auth: "key",
      connectHint: "/connect --json", tools: ["List_Issues"]
    }]);
    expect((await search({ query: "mail" }))[0]?.auth).toBe("oauth");
    const files = (await search({ query: "files" }))[0]!;
    expect(files.auth).toBe("none");
    expect(files).not.toHaveProperty("tools");
    expect((await search({ query: "sms" }))[0]).toMatchObject({
      auth: "key", description: "Text messages (local setup required)"
    });
  });

  it.each(["", " \n\t ", 7, null])("refuses an empty or non-string query (%s) before loading", async (query) => {
    const load = vi.fn(() => fixture);
    const result = await createSearchConnectorsTool(load).execute({ query }, {} as never);
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_query" } });
    expect(load).not.toHaveBeenCalled();
  });

  it("refuses a missing query", async () => {
    expect(await createSearchConnectorsTool(() => fixture).execute({}, {} as never))
      .toMatchObject({ ok: false, error: { code: "invalid_query" } });
  });

  it.each([0, -1, 1.5, "10", null, Number.NaN, Number.POSITIVE_INFINITY])("refuses invalid limit %s", async (limit) => {
    const load = vi.fn(() => fixture);
    expect(await createSearchConnectorsTool(load).execute({ query: "code", limit }, {} as never))
      .toMatchObject({ ok: false, error: { code: "invalid_limit" } });
    expect(load).not.toHaveBeenCalled();
  });

  it("returns a fixed typed error for an absent registry or failed loader, without exception details", async () => {
    const syntheticSecret = randomUUID();
    const absent = await createSearchConnectorsTool(() => undefined).execute({ query: "code" }, {} as never);
    const failed = await createSearchConnectorsTool(async () => { throw new Error(syntheticSecret); })
      .execute({ query: "code" }, {} as never);
    expect(absent).toEqual({
      ok: false, error: { code: "connector_registry_unavailable", message: "The bundled connector registry is unavailable." }
    });
    expect(failed).toEqual(absent);
    expect(JSON.stringify(failed)).not.toContain(syntheticSecret);
    expect(await search({ query: "code" }, [])).toEqual([]);
  });

  it("handles a missing generated export through the default lazy loader", async () => {
    vi.doMock("./connector-recipes.generated.js", () => ({ CONNECTOR_CATALOG: undefined }));
    expect(await createSearchConnectorsTool().execute({ query: "code" }, {} as never))
      .toMatchObject({ ok: false, error: { code: "connector_registry_unavailable" } });
  });

  it("does not read or emit credential-bearing configuration or arbitrary extra fields", async () => {
    const syntheticSecret = randomUUID();
    const entry = {
      id: "safe", label: "Safe", summary: "Recorded fixture", auth: "api_key" as const,
      authToken: syntheticSecret, headers: { Authorization: syntheticSecret },
      env: { TOKEN: syntheticSecret }, credentials: { token: syntheticSecret },
      requiresEnv: ["FIXTURE_TOKEN"], setupNote: syntheticSecret,
      get server(): never { throw new Error("must not read server configuration"); }
    };
    const results = await search({ query: "safe" }, [entry]);
    expect(results).toEqual([{
      id: "safe", name: "Safe", description: "Recorded fixture", auth: "key", connectHint: "/connect --json"
    }]);
    expect(JSON.stringify(results)).not.toContain(syntheticSecret);
    expect(await search({ query: syntheticSecret }, [entry])).toEqual([]);
  });

  it("registers one callable built-in without credentials or browser and reads the real generated registry", async () => {
    const platform = await discoverPlatformAgentTools({ env: {}, enableBrowser: false });
    const registered = platform.tools.filter((tool) => tool.name === "search_connectors");
    expect(registered).toHaveLength(1);
    const tool = registered[0]!;
    expect(builtInToolIdentity(tool.annotations)).toBe("search_connectors");
    expect(tool.annotations).toMatchObject({ readOnly: true, risk: "low", approval: { mode: "never" } });
    expect(tool.inputSchema).toMatchObject({ required: ["query"], additionalProperties: false });
    expect(platform.notes).toContain("search_connectors: enabled (bundled registry, offline)");
    const github = CONNECTOR_CATALOG.find((entry) => entry.id === "github")!;
    expect(github).toBeDefined();
    expect(await tool.execute({ query: "GiThUb" }, {} as never)).toEqual({ ok: true, results: [{
      id: github.id, name: github.label, description: github.summary, auth: "key", connectHint: "/connect --json"
    }] });
  });
});
