import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogBackedRegistry } from "../providers/catalog-registry.js";
import { loadModelsDevCatalog, readModelsDevFile } from "./models-dev.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "omega-models-dev-file-"));
  file = path.join(dir, "models-dev.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the saved list of models", () => {
  it("is read as JSON once for the two places of a start that ask for it", async () => {
    await writeFile(
      file,
      JSON.stringify({
        fetchedAt: Date.now(),
        api: { openai: { id: "openai", models: {}, mark: "one-reading" } },
      }),
    );
    const parse = vi.spyOn(JSON, "parse");
    await Promise.all([
      catalogBackedRegistry({ cacheDir: dir }),
      loadModelsDevCatalog({ cacheDir: dir, env: {} }),
    ]);
    await loadModelsDevCatalog({ cacheDir: dir, env: {} });
    expect(
      parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes("one-reading")),
    ).toHaveLength(1);
  });

  it("is read again when the file was written since", async () => {
    await writeFile(file, '{"fetchedAt":1}');
    expect(await readModelsDevFile(file)).toEqual({ fetchedAt: 1 });
    await writeFile(file, '{"fetchedAt":2}');
    await utimes(file, new Date(), new Date(Date.now() + 5_000));
    expect(await readModelsDevFile(file)).toEqual({ fetchedAt: 2 });
  });

  it("is asked for again after a failure", async () => {
    await expect(readModelsDevFile(file)).rejects.toThrow();
    await writeFile(file, "{");
    await expect(readModelsDevFile(file)).rejects.toThrow();
    await writeFile(file, '{"fetchedAt":3}');
    expect(await readModelsDevFile(file)).toEqual({ fetchedAt: 3 });
  });
});
