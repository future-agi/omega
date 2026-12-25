import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as omega from "./index.js";

type Store = Readonly<Record<string, (...args: unknown[]) => unknown>>;
/** No shape that a masker knows, so only an error that quotes nothing leaves it out. */
const VALUE = ["zqv", "wkx", "jyp"].join("");
const FAULT = "is not valid JSON at line 2 column 11";
const listOf = (value: unknown): string | undefined => {
  const names = Object.getOwnPropertyNames((value as { prototype?: object }).prototype ?? {});
  return names.find((name) => name === "list") ?? names.find((name) => name.startsWith("list"));
};
const stores = Object.entries(omega).filter(
  ([name, value]) => /^File.*(Store|Registry)$/u.test(name) && listOf(value) !== undefined,
);

describe("a store whose file is not valid JSON", () => {
  let root = "";
  let file = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-broken-store-"));
    file = join(root, "a.json");
    writeFileSync(file, `{\n  "note": ${VALUE}\n}`);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("covers the stores of the package", () => expect(stores.length).toBeGreaterThan(40));

  it.each(stores)("%s names the file and the place and quotes nothing", async (name, value) => {
    const open = value as unknown as new (file: string, options?: object) => Store;
    const error = await Promise.resolve()
      .then(() =>
        new open(file, { encryption: false })[listOf(value)!]!(
          name === "FileMemoryStore" ? undefined : {},
        ),
      )
      .then(
        () => undefined,
        (thrown: Error) => thrown,
      );
    expect(error?.message).toContain(file);
    expect(error?.message).toContain(FAULT);
    const said = `${String(error)} ${String(error?.cause)}`;
    for (let at = 0; at + 4 <= VALUE.length; at += 1)
      expect(said).not.toContain(VALUE.slice(at, at + 4));
  });
});
