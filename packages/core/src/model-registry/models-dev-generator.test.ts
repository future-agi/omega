import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { modelsDevPrefixRoutes } from "../models.js";
import { classifyModelsDevApi, renderModelsDevProvidersModule } from "./models-dev-protocol.js";
import { renderModelsDevOtherProtocols } from "./models-dev-routes.js";

/**
 * The snapshot generator's own code: argument parsing, where it reads the catalog from, and the two
 * files it writes. It runs against the source modules here (no build) and a fake `fetch` (no network).
 */
const generator = await import("../../scripts/gen-models-dev-providers.mjs");
const core = { classifyModelsDevApi, renderModelsDevProvidersModule, modelsDevPrefixRoutes, renderModelsDevOtherProtocols };

const API = {
  "fireworks-ai": { id: "fireworks-ai", name: "Fireworks AI", npm: "@ai-sdk/openai-compatible", api: "https://api.fireworks.ai/inference/v1", env: ["FIREWORKS_API_KEY"], models: {} },
  azure: { id: "azure", name: "Azure", npm: "@ai-sdk/azure", env: ["AZURE_RESOURCE_NAME", "AZURE_API_KEY"] },
  "github-copilot": { id: "github-copilot", name: "GitHub Copilot", npm: "@ai-sdk/openai-compatible", api: "https://api.githubcopilot.com", env: ["GITHUB_TOKEN"] },
  groq: { id: "groq", name: "Groq", npm: "@ai-sdk/groq", api: "https://api.groq.com/openai/v1", env: ["GROQ_API_KEY"] }
};

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "models-dev-gen-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("gen-models-dev-providers.mjs", () => {
  it("parses --from, --date and --out, defaulting to today and the model-registry folder", () => {
    const defaults = generator.parseArgs([], "2026-10-03");
    expect(defaults.from).toBeUndefined();
    expect(defaults.date).toBe("2026-10-03");
    expect(defaults.out.split(path.sep).slice(-2)).toEqual(["src", "model-registry"]);
    expect(generator.parseArgs(["--from", "api.json", "--date", "2026-01-02", "--out", "/tmp/x"], "2026-10-03"))
      .toEqual({ from: "api.json", date: "2026-01-02", out: "/tmp/x" });
  });

  it("refuses an unknown argument, a malformed date and a flag with no value", () => {
    expect(() => generator.parseArgs(["--bogus"])).toThrow(/unknown argument: --bogus/);
    expect(() => generator.parseArgs(["--date", "2026-1-2"])).toThrow("--date takes YYYY-MM-DD, got 2026-1-2");
    // `--from` with nothing after it must not fall back to fetching the network.
    expect(() => generator.parseArgs(["--from"])).toThrow("--from takes a value");
    expect(() => generator.parseArgs(["--out", "--date", "2026-01-02"])).toThrow("--out takes a value");
  });

  it("reads a saved api.json, or fetches models.dev and refuses a failed response", async () => {
    const dir = scratch();
    const file = path.join(dir, "api.json");
    writeFileSync(file, JSON.stringify(API));
    expect(await generator.readApi(file)).toEqual(API);

    const urls: string[] = [];
    const ok = (async (url: string) => { urls.push(url); return Response.json(API); }) as unknown as typeof fetch;
    expect(await generator.readApi(undefined, ok)).toEqual(API);
    expect(urls).toEqual(["https://models.dev/api.json"]);
    const down = (async () => new Response("no", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch;
    await expect(generator.readApi(undefined, down)).rejects.toThrow("models.dev fetch failed: 503 Service Unavailable");
  });

  it("writes the snapshot module and the refused list, and prints the route counts", async () => {
    const dir = scratch();
    const from = path.join(dir, "api.json");
    writeFileSync(from, JSON.stringify(API));
    const lines: string[] = [];
    await generator.main(["--from", from, "--date", "2026-01-02", "--out", dir], { loadCore: async () => core, write: (line: string) => lines.push(line) });

    const providers = classifyModelsDevApi(API);
    const refused = modelsDevPrefixRoutes(providers).filter((entry) => entry.route === "none");
    expect(readFileSync(path.join(dir, "models-dev-providers.ts"), "utf8")).toBe(renderModelsDevProvidersModule(providers, "2026-01-02"));
    expect(readFileSync(path.join(dir, "models-dev-other-protocols.json"), "utf8")).toBe(renderModelsDevOtherProtocols(providers, refused, "2026-01-02"));
    expect(refused.map((entry) => entry.id)).toEqual(["github-copilot"]);
    expect(lines).toEqual(['models.dev 2026-01-02: 4 providers; routes {"models.dev":1,"none":1,"omega":2}\n']);
  });
});
