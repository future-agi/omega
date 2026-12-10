import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, parseAgentSpec } from "@omega/core";
import { markTestFetch, scriptedModel } from "@omega/core/testing";
import { createDefaultToolRegistry } from "./contract-registries.js";
import { coreRouteProvider, readRunSpecJson } from "./run-spec-file.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
const specFile = async (body: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-run-spec-"));
  dirs.push(dir);
  const file = path.join(dir, "agent.json");
  await writeFile(file, body);
  return file;
};
const base = { id: "pong", name: "Pong", instructions: "Answer in one short line.", model: "scripted" };

/** The runtime `omega run` builds: the CLI's own default tool registry, here with a scripted model. */
function cliRuntime(model: ReturnType<typeof scriptedModel>) {
  return new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: createDefaultToolRegistry() });
}
const offered = (model: ReturnType<typeof scriptedModel>) => (model.requests[0]!.tools ?? []).map((t) => t.name);

describe("omega run: the tools a spec grants", () => {
  it("a spec with tools: [] reaches the model with no tool, so the CLI's remember tool is not offered", async () => {
    const model = scriptedModel({ turns: ["Paris."] });
    const spec = parseAgentSpec(JSON.parse(JSON.stringify({ ...base, model: model.id, tools: [] })));
    const out = await cliRuntime(model).run(spec, { input: "capital of France?" });
    expect(offered(model)).toEqual([]);
    expect(out.content).toBe("Paris.");
  });

  it("a model that calls remember anyway gets a failed tool result, not a stored memory", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [{ id: "c1", name: "remember", arguments: { content: "x" } as never }] }, "ok"] });
    const spec = parseAgentSpec({ ...base, model: model.id, tools: [] });
    const out = await cliRuntime(model).run(spec, { input: "hi" });
    expect(out.toolResults[0]!.ok).toBe(false);
  });

  it("a spec with no tools key is offered the CLI's tools, remember among them", async () => {
    const model = scriptedModel({ turns: ["ok"] });
    await cliRuntime(model).run(parseAgentSpec({ ...base, model: model.id }), { input: "hi" });
    expect(offered(model)).toContain("remember");
  });

  it("a spec naming remember is offered exactly that", async () => {
    const model = scriptedModel({ turns: ["ok"] });
    await cliRuntime(model).run(parseAgentSpec({ ...base, model: model.id, tools: ["remember"] }), { input: "hi" });
    expect(offered(model)).toEqual(["remember"]);
  });
});

describe("omega run: reading the spec file", () => {
  it("returns the parsed JSON", async () => {
    expect(await readRunSpecJson(await specFile(JSON.stringify(base)))).toEqual(base);
  });
  it("names the file and the --spec flag when the file is missing", async () => {
    await expect(readRunSpecJson("/nonexistent/agent.json")).rejects.toThrow(/cannot read the agent spec \/nonexistent\/agent\.json.*--spec/);
  });
  it.each(["", "{", "not json", "{'a':1}"])("names the file when %j is not JSON", async (body) => {
    const file = await specFile(body);
    await expect(readRunSpecJson(file)).rejects.toThrow(new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not valid JSON`));
  });
  it("DX-07: never leaks raw file content prefixes in JSON.parse SyntaxError messages", async () => {
    const file = await specFile("##\n# User Database\nroot:x:0:0:root:/root:/bin/sh\nSECRET_API_KEY=supersecretvalue123\n");
    let caught: Error | undefined;
    try {
      await readRunSpecJson(file, "omega validate");
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toContain("is not valid JSON");
    expect(caught!.message).not.toContain("User Database");
    expect(caught!.message).not.toContain("root:x:0:0");
    expect(caught!.message).not.toContain("SECRET_API_KEY");
    expect(caught!.message).not.toContain("##");
  });
});

describe("omega run: a vendor that refuses a call", () => {
  const stubVendor = (statuses: number[]) => {
    const seen: number[] = [];
    // Marked as a test's stand-in: a provider built with no `fetch` calls no other replaced global fetch.
    vi.stubGlobal("fetch", markTestFetch((async () => {
      const status = statuses[Math.min(seen.length, statuses.length - 1)]!;
      seen.push(status);
      return new Response(JSON.stringify({ error: { message: "refused" } }), { status, headers: { "retry-after": "0" } });
    }) as typeof fetch));
    return seen;
  };
  const ask = (provider: { generate(r: never): Promise<unknown> }) =>
    provider.generate({ agent: { id: "a", name: "a", instructions: "x", model: "groq:m" }, messages: [{ role: "user", content: "hi" }], tools: [] } as never);
  afterEach(() => { vi.unstubAllGlobals(); });

  it("sends a 429 again before reporting it, and sends it once under OMEGA_MODEL_RETRY=off", async () => {
    // The provider captures the global fetch when it is built, so the vendor is stubbed first.
    const seen = stubVendor([429, 400]);
    const route = coreRouteProvider("groq", "m", { GROQ_API_KEY: "k" });
    if (!("provider" in route)) throw new Error(route.reason);
    await expect(ask(route.provider as never)).rejects.toThrow(/400/);
    expect(seen).toEqual([429, 400]);
    vi.unstubAllGlobals();
    const once = stubVendor([429, 200]);
    const off = coreRouteProvider("groq", "m", { GROQ_API_KEY: "k", OMEGA_MODEL_RETRY: "off" });
    if (!("provider" in off)) throw new Error(off.reason);
    await expect(ask(off.provider as never)).rejects.toThrow(/429/);
    expect(once).toEqual([429]);
  });
});
