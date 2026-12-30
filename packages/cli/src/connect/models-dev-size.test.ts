/** The list of models.dev is 7.5 MB, and a start of the chat reads it while somebody types. Of more than 300 providers Omega reads a tenth. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModelRegistry } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogBackedRegistry } from "../providers/catalog-registry.js";
import { refreshModelList } from "./model-list-refresh.js";
import {
  loadModelsDevCatalog,
  MODELS_DEV_PROVIDERS_READ,
  resetModelsDevRefreshCache,
} from "./models-dev.js";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(path.join(tmpdir(), "omega-models-dev-size-"))));
afterEach(() => {
  vi.restoreAllMocks();
  resetModelsDevRefreshCache();
  rmSync(dir, { recursive: true, force: true });
});
const file = (): string => path.join(dir, "models-dev.json");
const models = (name: string) => ({
  id: name,
  models: Object.fromEntries(
    Array.from({ length: 40 }, (_, at) => [
      `${name}-${at}`,
      {
        id: `${name}-${at}`,
        cost: { input: 1, output: 2 },
        limit: { context: 1000, output: 100 },
        note: "x".repeat(150),
      },
    ]),
  ),
});
/** As long as the real one, with the providers that Omega reads among 330. */
const whole = Object.fromEntries([
  ...Array.from({ length: 300 }, (_, at) => [`stranger-${at}`, models(`stranger-${at}`)]),
  ...[...MODELS_DEV_PROVIDERS_READ].map((id) => [id, models(id)]),
]);
const answer = (body: string): typeof fetch =>
  (async () => new Response(body)) as unknown as typeof fetch;
/** The longest text that was parsed in one go. */
const longestParsed = (): (() => number) => {
  const parse = vi.spyOn(JSON, "parse");
  return () => Math.max(0, ...parse.mock.calls.map(([text]) => String(text).length));
};

describe("the list of models.dev", () => {
  it("is read for every provider that core's registry looks up in it", () => {
    const asked = builtinModelRegistry()
      .listProviders()
      .flatMap(({ catalogProviderId }) => catalogProviderId ?? []);
    expect(asked.length).toBeGreaterThan(20);
    expect(asked.filter((id) => !MODELS_DEV_PROVIDERS_READ.has(id))).toEqual([]);
  });

  it("of an earlier version is never parsed as a whole, gives the same, and is short from then on", async () => {
    const now = Date.now();
    writeFileSync(file(), JSON.stringify({ fetchedAt: now, api: whole }), { mode: 0o600 });
    const before = statSync(file()).size;
    expect(before).toBeGreaterThan(2_000_000);
    const longest = longestParsed();
    const [backed, catalog] = await Promise.all([
      catalogBackedRegistry({ cacheDir: dir }),
      loadModelsDevCatalog({ cacheDir: dir, env: {} }),
    ]);
    expect(longest()).toBeLessThan(100_000);
    vi.restoreAllMocks();
    const direct = await catalogBackedRegistry({
      api: whole as never,
      dated: new Date(now).toISOString().slice(0, 10),
    });
    expect(backed.models).toBe(direct.models);
    expect(catalog.anthropic?.models).toHaveLength(40);
    const saved = JSON.parse(readFileSync(file(), "utf8")) as { fetchedAt: number; api: object };
    expect(saved.fetchedAt, "it is as old as it was").toBe(now);
    expect(Object.keys(saved.api).sort()).toEqual([...MODELS_DEV_PROVIDERS_READ].sort());
    expect(statSync(file()).size).toBeLessThan(before / 5);
    expect(readdirSync(dir), "nothing is left beside it").toEqual(["models-dev.json"]);
    const longestAgain = longestParsed();
    const again = await loadModelsDevCatalog({ cacheDir: dir, env: {} });
    expect(again).toEqual(catalog);
    expect(longestAgain(), "the short one is read in pieces too").toBeLessThan(100_000);
  });

  it("is neither parsed nor saved as a whole when a new one comes", async () => {
    const body = JSON.stringify(whole);
    const longest = longestParsed();
    const written = vi.spyOn(JSON, "stringify");
    const catalog = await loadModelsDevCatalog({
      cacheDir: dir,
      env: {},
      fetch: answer(body),
      force: true,
    });
    expect(longest()).toBeLessThan(100_000);
    const pieces = written.mock.results.map(({ value }) => String(value).length);
    expect(Math.max(...pieces)).toBeLessThan(100_000);
    expect(catalog.openai?.models).toHaveLength(40);
    expect(statSync(file()).size).toBeLessThan(2_000_000);
  });

  it("counts as not answered when what comes is cut off, and the saved one stays", async () => {
    await loadModelsDevCatalog({
      cacheDir: dir,
      env: {},
      fetch: answer(JSON.stringify(whole)),
      force: true,
    });
    const saved = readFileSync(file(), "utf8");
    for (const body of [JSON.stringify(whole).slice(0, 2_500_000), "<html>"]) {
      const result = await refreshModelList({
        homeDir: dir,
        env: { HOME: dir },
        fetch: answer(body),
        trigger: "manual",
      });
      expect(result.sources.find(({ source }) => source === "models.dev")).toMatchObject({
        status: "failed",
        reason: "unreadable answer",
      });
      expect(readFileSync(file(), "utf8")).toBe(saved);
    }
  });
});
